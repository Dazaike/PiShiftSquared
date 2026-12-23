/**
 * The HTTP server: local-only security checks, routing, the UI files (or a proxy to them) and the
 * SSE event stream. This server can run shell commands through the agent, so it is strict about
 * who may talk to it.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import { ascendingId } from "./ids";
import { Binary, HttpError, type Route } from "./routes";
import type { Store } from "./store";

const MAX_BODY_BYTES = 64 * 1024 * 1024;
const HEARTBEAT_MS = 15_000;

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

async function serveFile(root: string, request: IncomingMessage, response: ServerResponse, path: string): Promise<void> {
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
  const etag = `"${info.size.toString(36)}-${Math.round(info.mtimeMs).toString(36)}"`;
  const headers = { "cache-control": "no-cache", etag };
  if (request.headers["if-none-match"] === etag) {
    response.writeHead(304, headers).end();
    return;
  }
  response.writeHead(200, {
    ...headers,
    "content-type": MIME[extname(file).toLowerCase()] ?? "application/octet-stream",
    "content-length": info.size,
  });
  if (request.method === "HEAD") response.end();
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

export async function startHttp({ port, token, ui, store, routes }: HttpOptions): Promise<HttpServer> {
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
  const streams = new Set<ServerResponse>();
  let actualPort = port;

  const unsubscribe = store.subscribe((event) => {
    const frame = `data: ${JSON.stringify(event)}\n\n`;
    for (const stream of streams) stream.write(frame);
  });
  const heartbeat = setInterval(() => {
    for (const stream of streams) stream.write(": heartbeat\n\n");
  }, HEARTBEAT_MS);
  heartbeat.unref();

  const openStream = (request: IncomingMessage, response: ServerResponse): void => {
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
      "x-content-type-options": "nosniff",
    });
    request.socket.setNoDelay(true);
    const hello = { id: ascendingId("evt"), type: "server.connected", data: { stream: randomBytes(8).toString("hex") } };
    response.write(`data: ${JSON.stringify(hello)}\n\n`);
    streams.add(response);
    response.on("close", () => streams.delete(response));
  };

  const api = async (request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> => {
    const given = Buffer.from(request.headers.authorization ?? "");
    if (given.length !== authorization.length || !timingSafeEqual(given, authorization)) {
      // No `WWW-Authenticate`: the UI reads that as a proxy challenge and reloads.
      sendJson(response, 401, { _tag: "UnauthorizedError", message: "Wrong or missing password" });
      return;
    }
    const method = request.method!;
    if (method === "GET" && url.pathname === "/api/event") {
      openStream(request, response);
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
    const result = await route.handler({ params, query: url.searchParams, body });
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

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const hosts = [`127.0.0.1:${actualPort}`, `localhost:${actualPort}`];
    const origin = request.headers.origin;
    if (
      !hosts.includes(request.headers.host ?? "") ||
      (origin !== undefined && !hosts.some((host) => origin === `http://${host}`)) ||
      request.method === "OPTIONS"
    ) {
      sendJson(response, 403, { _tag: "ForbiddenError", message: "Only the local web UI may call this server" });
      return;
    }
    // A request target that starts with "//" must stay a path.
    const url = new URL(`http://127.0.0.1${request.url}`);
    if (/^\/(api|auth)(\/|$)/.test(url.pathname)) {
      if (url.pathname.startsWith("/auth")) {
        sendJson(response, 404, { _tag: "NotFoundError", message: `Not found: ${url.pathname}` });
      } else await api(request, response, url);
      return;
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405).end();
      return;
    }
    if (upstream) await proxy(upstream, request, response, url);
    else if (root) await serveFile(root, request, response, decodeURIComponent(url.pathname));
    else response.writeHead(404).end();
  };

  const server: Server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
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
  });

  const listening = Promise.withResolvers<void>();
  server.once("error", listening.reject);
  server.listen(port, "127.0.0.1", listening.resolve);
  await listening.promise;
  const address = server.address();
  if (address && typeof address === "object") actualPort = address.port;

  return {
    port: actualPort,
    async close() {
      unsubscribe();
      clearInterval(heartbeat);
      for (const stream of streams) stream.end();
      const closed = Promise.withResolvers<void>();
      server.close(() => closed.resolve());
      server.closeAllConnections();
      await closed.promise;
    },
  };
}
