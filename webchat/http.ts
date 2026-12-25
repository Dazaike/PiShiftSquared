/**
 * The HTTP server: security checks, routing, the UI files (or a proxy to them) and the SSE event
 * stream. This server can run shell commands through the agent, so it is strict about who may
 * talk to it: this machine with the desktop's password, and, while phone access is on, paired
 * devices on the local network with their own credentials.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { pipeline, Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import { createGzip } from "node:zlib";
import { ascendingId } from "./ids";
import type { Remote } from "./remote";
import { Binary, HttpError, type Route } from "./routes";
import type { Store } from "./store";

const MAX_BODY_BYTES = 64 * 1024 * 1024;
const HEARTBEAT_MS = 15_000;
/** Managing phone access, updating this computer's software and stopping the bridge are for this machine alone. */
const LOCAL_ONLY = /^\/api\/(pair|remote|shutdown|updates)(\/|$)/;
const DEVICE_COOKIE = "pishift_device";
/** Chrome keeps no cookie longer. */
const COOKIE_SECONDS = 400 * 24 * 60 * 60;
const UNPAIRED = "This device is not paired. On your computer, open PiShift² > Settings > Pairing and scan the code.";
/** Worth gzipping for a phone on Wi-Fi: the web app is tens of megabytes. */
const COMPRESSIBLE = /\.(html|m?js|wasm|css|json|webmanifest|svg|aff|dic|psbcpack)$/i;

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".wasm": "application/wasm",
  ".css": "text/css",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".aff": "text/plain",
  ".dic": "text/plain",
};

const PROXIED_HEADERS = ["content-type", "etag", "cache-control", "content-security-policy"];

export interface HttpOptions {
  port: number;
  token: string;
  /** A directory of built UI files, or the URL of a server that has them. Without one, only the API is served. */
  ui?: string;
  store: Store;
  routes: Route[];
  remote: Remote;
}

export interface HttpServer {
  port: number;
  close(): Promise<void>;
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "PayloadTooLargeError", "Request body is too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function serveFile(
  root: string,
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  compress: boolean,
): Promise<void> {
  let file = resolve(root, `.${path}`);
  if (file !== root && !file.startsWith(root + sep)) {
    response.writeHead(403).end();
    return;
  }
  let info = await stat(file).catch(() => undefined);
  if (!info?.isFile()) {
    // A route of the app, not a missing asset.
    if (extname(path) && path !== "/") {
      response.writeHead(404).end();
      return;
    }
    file = join(root, "index.html");
    info = await stat(file);
  }
  const gzip = compress && COMPRESSIBLE.test(file) && /\bgzip\b/.test(String(request.headers["accept-encoding"] ?? ""));
  const etag = `"${info.size.toString(36)}-${Math.round(info.mtimeMs).toString(36)}${gzip ? "-gz" : ""}"`;
  const headers = { "cache-control": "no-cache", etag, vary: "accept-encoding" };
  if (request.headers["if-none-match"] === etag) {
    response.writeHead(304, headers).end();
    return;
  }
  response.writeHead(200, {
    ...headers,
    "content-type": MIME[extname(file).toLowerCase()] ?? "application/octet-stream",
    ...(gzip ? { "content-encoding": "gzip" } : { "content-length": info.size }),
  });
  if (request.method === "HEAD") response.end();
  // A phone that leaves mid-download only ends the stream.
  else if (gzip) pipeline(createReadStream(file), createGzip({ level: 4 }), response, () => {});
  else createReadStream(file).pipe(response);
}

async function proxy(upstream: string, request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
  // Never hand our credentials to the server we borrow files from.
  url.searchParams.delete("password");
  url.searchParams.delete("auth_token");
  const headers: Record<string, string> = { "accept-encoding": "identity" };
  const match = request.headers["if-none-match"];
  if (match) headers["if-none-match"] = match;
  const source = await fetch(upstream + url.pathname + url.search, {
    method: request.method,
    headers,
    redirect: "manual",
  });
  const forwarded: Record<string, string> = {};
  for (const name of PROXIED_HEADERS) {
    const value = source.headers.get(name);
    if (value) forwarded[name] = value;
  }
  response.writeHead(source.status, forwarded);
  if (source.body) Readable.fromWeb(source.body as ReadableStream).pipe(response);
  else response.end();
}

export async function startHttp({ port, token, ui, store, routes, remote }: HttpOptions): Promise<HttpServer> {
  const upstream = ui && /^https?:\/\//.test(ui) ? ui.replace(/\/+$/, "") : undefined;
  const root = ui && !upstream ? resolve(ui) : undefined;
  if (upstream) {
    const probe = await fetch(`${upstream}/`).catch(() => undefined);
    if (!probe?.ok) {
      throw new Error(`opencode UI not reachable at ${upstream}; run "opencode service start" or pass --ui <url|dir>`);
    }
  } else if (root && !(await stat(join(root, "index.html")).catch(() => undefined))) {
    throw new Error(`No index.html in ${root}; pass --ui <url|dir>`);
  }

  const authorization = Buffer.from(`Basic ${Buffer.from(`opencode:${token}`).toString("base64")}`);
  const unknown = new Set<string>();
  /** Open event streams, each with the paired device it goes to, if any. */
  const streams = new Map<ServerResponse, string | undefined>();
  let actualPort = port;

  const unsubscribe = store.subscribe((event) => {
    const frame = `data: ${JSON.stringify(event)}\n\n`;
    for (const stream of streams.keys()) stream.write(frame);
  });
  const heartbeat = setInterval(() => {
    for (const stream of streams.keys()) stream.write(": heartbeat\n\n");
  }, HEARTBEAT_MS);
  heartbeat.unref();
  remote.onRevoke((revoked) => {
    for (const [stream, device] of streams) {
      if (device !== revoked) continue;
      // Out of the list first: an event published before `close` fires must not be written to it.
      streams.delete(stream);
      stream.end();
    }
  });

  const openStream = (request: IncomingMessage, response: ServerResponse, device: string | undefined): void => {
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
      "x-content-type-options": "nosniff",
    });
    request.socket.setNoDelay(true);
    const hello = { id: ascendingId("evt"), type: "server.connected", data: { stream: randomBytes(8).toString("hex") } };
    response.write(`data: ${JSON.stringify(hello)}\n\n`);
    streams.set(response, device);
    response.on("close", () => streams.delete(response));
  };

  /** `device` is the paired device asking over the LAN; without one, the desktop's password is needed. */
  const api = async (request: IncomingMessage, response: ServerResponse, url: URL, device?: string): Promise<void> => {
    const given = Buffer.from(request.headers.authorization ?? "");
    if (!device && (given.length !== authorization.length || !timingSafeEqual(given, authorization))) {
      // No `WWW-Authenticate`: the UI reads that as a proxy challenge and reloads.
      sendJson(response, 401, { _tag: "UnauthorizedError", message: "Wrong or missing password" });
      return;
    }
    const method = request.method!;
    if (method === "GET" && url.pathname === "/api/event") {
      openStream(request, response, device);
      return;
    }
    let match: RegExpExecArray | null = null;
    const route = routes.find((candidate) => {
      if (candidate.method !== method) return false;
      match = candidate.pattern.exec(url.pathname);
      return match !== null;
    });
    if (!route) {
      const key = `${method} ${url.pathname}`;
      if (!unknown.has(key)) {
        unknown.add(key);
        console.warn(`unknown endpoint: ${key}`);
      }
      sendJson(response, 404, { _tag: "NotFoundError", message: `Not found: ${key}` });
      return;
    }

    const raw = method === "GET" ? undefined : await readBody(request);
    let body: Record<string, unknown> = {};
    if (raw?.length) {
      if (method !== "DELETE" && !request.headers["content-type"]?.startsWith("application/json")) {
        sendJson(response, 403, { _tag: "ForbiddenError", message: "Content-Type must be application/json" });
        return;
      }
      try {
        const parsed: unknown = JSON.parse(raw.toString("utf8"));
        if (parsed && typeof parsed === "object") body = parsed as Record<string, unknown>;
      } catch {
        throw new HttpError(400, "InvalidRequestError", "Body is not valid JSON");
      }
    }
    const params = (match! as RegExpExecArray).slice(1).map(decodeURIComponent);
    const result = await route.handler({ params, query: url.searchParams, body, device: device !== undefined });
    if (result === undefined) response.writeHead(204).end();
    else if (result instanceof Binary) {
      // The type is the remote server's word: never let it run as a page on this origin.
      response.writeHead(200, {
        "content-type": result.type,
        "content-length": result.body.length,
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
        "x-content-type-options": "nosniff",
      });
      response.end(result.body);
    } else sendJson(response, 200, result);
  };

  /** The token in a Basic `Authorization` header, as the web app signs its API calls. */
  const signed = (request: IncomingMessage): string | undefined => {
    const basic = /^Basic ([A-Za-z0-9+/=]+)$/.exec(request.headers.authorization ?? "")?.[1];
    return basic && /^opencode:(.+)$/.exec(Buffer.from(basic, "base64").toString("utf8"))?.[1];
  };
  /** The token a paired browser's page loads carry. */
  const remembered = (request: IncomingMessage): string | undefined =>
    new RegExp(`(?:^|;\\s*)${DEVICE_COOKIE}=([\\w-]+)`).exec(request.headers.cookie ?? "")?.[1];

  /** A pairing link: a browser gets its cookie and the app, anything else the token. */
  const connectDevice = (request: IncomingMessage, response: ServerResponse, code: string): void => {
    const browser = request.headers.accept?.includes("text/html");
    const previous = remote.device(remembered(request));
    const paired = remote.redeem(code, request.headers["user-agent"] ?? "", previous);
    if (!paired) {
      if (browser) {
        response.writeHead(401, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
        response.end("This pairing code has expired or was already used. Show a new one on your computer.");
      } else sendJson(response, 401, { _tag: "UnauthorizedError", message: "Wrong or expired pairing code" });
      return;
    }
    response.setHeader("set-cookie", `${DEVICE_COOKIE}=${paired}; Path=/; Max-Age=${COOKIE_SECONDS}; HttpOnly; SameSite=Lax`);
    if (browser) response.writeHead(303, { location: `/#token=${paired}`, "cache-control": "no-store" }).end();
    else sendJson(response, 200, { token: paired });
  };

  /** `lan` is the listener other devices reach; the other one is this machine's own. */
  const handle = async (request: IncomingMessage, response: ServerResponse, lan: boolean): Promise<void> => {
    const hosts = lan ? remote.hosts() : [`127.0.0.1:${actualPort}`, `localhost:${actualPort}`];
    const origin = request.headers.origin;
    if (
      (lan && !remote.admits(request.socket.remoteAddress)) ||
      !hosts.includes(request.headers.host ?? "") ||
      (origin !== undefined && !hosts.some((host) => origin === `http://${host}`)) ||
      request.method === "OPTIONS"
    ) {
      sendJson(response, 403, { _tag: "ForbiddenError", message: "Only this app's own web UI may call this server" });
      return;
    }
    // A request target that starts with "//" must stay a path.
    const url = new URL(`http://127.0.0.1${request.url}`);
    const isApi = /^\/(api|auth)(\/|$)/.test(url.pathname);
    let device: string | undefined;
    if (lan) {
      const code = /^\/auth\/connect\/([\w-]+)$/.exec(url.pathname)?.[1];
      if (code && request.method === "GET") {
        connectDevice(request, response, code);
        return;
      }
      // Only page loads go by the cookie: an API call another site makes a browser send stays unsigned.
      device = remote.device(isApi ? signed(request) : (remembered(request) ?? signed(request)));
      if (!device) {
        if (isApi) sendJson(response, 401, { _tag: "UnauthorizedError", message: "Not paired" });
        else response.writeHead(401, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }).end(UNPAIRED);
        return;
      }
      if (LOCAL_ONLY.test(url.pathname)) {
        sendJson(response, 403, { _tag: "ForbiddenError", message: "Only the computer itself may do this" });
        return;
      }
    }
    if (isApi) {
      if (url.pathname.startsWith("/auth")) {
        sendJson(response, 404, { _tag: "NotFoundError", message: `Not found: ${url.pathname}` });
      } else await api(request, response, url, device);
      return;
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405).end();
      return;
    }
    if (upstream) await proxy(upstream, request, response, url);
    else if (root) await serveFile(root, request, response, decodeURIComponent(url.pathname), lan);
    else response.writeHead(404).end();
  };

  const listener =
    (lan: boolean): RequestListener =>
    (request, response) => {
      handle(request, response, lan).catch((error: unknown) => {
        const known = error instanceof HttpError;
        if (!known) console.error(`${request.method} ${request.url?.split("?")[0]}:`, error);
        if (response.headersSent) {
          response.destroy();
          return;
        }
        sendJson(response, known ? error.status : 500, {
          _tag: known ? error.tag : "UnknownError",
          message: error instanceof Error ? error.message : String(error),
        });
      });
    };
  const server: Server = createServer(listener(false));

  const listening = Promise.withResolvers<void>();
  server.once("error", listening.reject);
  server.listen(port, "127.0.0.1", listening.resolve);
  await listening.promise;
  const address = server.address();
  if (address && typeof address === "object") actualPort = address.port;
  await remote.start(listener(true), actualPort);

  return {
    port: actualPort,
    async close() {
      unsubscribe();
      clearInterval(heartbeat);
      for (const stream of streams.keys()) stream.end();
      await remote.close();
      const closed = Promise.withResolvers<void>();
      server.close(() => closed.resolve());
      server.closeAllConnections();
      await closed.promise;
    },
  };
}
