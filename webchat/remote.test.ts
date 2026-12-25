import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startBridge, type Bridge } from "./bridge";
import type { RemoteStatus } from "./remote";
import { createRoutes, type RouteDeps } from "./routes";
import { Store } from "./store";

const root = mkdtempSync(join(tmpdir(), "webchat-remote-"));
const basic = (password: string): string => `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
const desktop = basic("secret");

let bridge: Bridge;
let local: string;
/** A second loopback address stands in for the LAN's. */
let lan: string;

beforeAll(async () => {
  mkdirSync(join(root, "ui"));
  writeFileSync(join(root, "ui", "index.html"), "<!doctype html>web app");
  bridge = await startBridge({
    cwd: root,
    port: 0,
    ui: join(root, "ui"),
    token: "secret",
    ompCommand: [process.execPath, join(import.meta.dirname, "test", "fake-omp.ts")],
    stateFile: join(root, "state.json"),
    lan: async () => ({ address: "127.0.0.2", netmask: "255.0.0.0" }),
    firewall: {
      check: async () => ({ allowed: true, blocked: false, publicNetwork: false }),
      allow: async () => {},
    },
  });
  local = new URL(bridge.url).origin;
  lan = local.replace("127.0.0.1", "127.0.0.2");
});

afterAll(async () => {
  await bridge.close();
  rmSync(root, { recursive: true, force: true });
});

async function manage<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(local + path, {
    method,
    headers: { authorization: desktop, ...(body !== undefined && { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  expect(response.status).toBe(200);
  const answer: { data: T } = await response.json();
  return answer.data;
}

/** Pairs as a phone's browser does, from the link. */
async function pair(): Promise<{ cookie: string; token: string; link: string }> {
  const { url } = await manage<{ url: string }>("POST", "/api/pair");
  const response = await fetch(url, { headers: { accept: "text/html" }, redirect: "manual" });
  expect(response.status).toBe(303);
  const token = response.headers.get("location")!.split("#token=")[1]!;
  return { cookie: response.headers.get("set-cookie")!.split(";")[0]!, token, link: url };
}

const status = async (path: string, headers: Record<string, string> = {}): Promise<number> =>
  (await fetch(lan + path, { headers })).status;

test("phone access is off until switched on, and closes when switched off", async () => {
  await expect(fetch(`${lan}/`)).rejects.toThrow();
  const on = await manage<RemoteStatus>("PUT", "/api/remote", { enabled: true });
  expect(on.url).toBe(lan);
  expect(await status("/")).toBe(401);
  await manage("PUT", "/api/remote", { enabled: false });
  await expect(fetch(`${lan}/`)).rejects.toThrow();
  expect((await fetch(`${local}/api/pair`, { method: "POST", headers: { authorization: desktop } })).status).toBe(503);
  // Windows takes two seconds to refuse a connection.
}, 20_000);

test("the network gets in only with a paired device's own credential", async () => {
  await manage("PUT", "/api/remote", { enabled: true });
  expect(await status("/api/session")).toBe(401);
  expect(await status("/api/session", { authorization: desktop })).toBe(401);
  expect(await status("/", { authorization: desktop })).toBe(401);

  const phone = await pair();
  expect((await fetch(phone.link, { redirect: "manual" })).status).toBe(401);
  expect(await (await fetch(`${lan}/`, { headers: { cookie: phone.cookie } })).text()).toContain("web app");
  expect(await status("/api/session", { authorization: basic(phone.token) })).toBe(200);
  // The cookie loads pages; it doesn't sign API calls.
  expect(await status("/api/session", { cookie: phone.cookie })).toBe(401);
  for (const path of ["/api/remote", "/api/pair", "/api/shutdown", "/api/updates/app", "/api/updates/omp"]) {
    const response = await fetch(lan + path, { method: "POST", headers: { authorization: basic(phone.token) } });
    expect(response.status).toBe(403);
  }
  // Nor from here: the device's credential is not the desktop's.
  expect((await fetch(`${local}/api/session`, { headers: { authorization: basic(phone.token) } })).status).toBe(401);
});

test("a name that only resolves to this machine is refused", async () => {
  const phone = await pair();
  const { promise, resolve } = Promise.withResolvers<number>();
  request(`${lan}/api/session`, { headers: { authorization: basic(phone.token), host: "evil.example" } }, (response) => {
    response.resume();
    resolve(response.statusCode!);
  }).end();
  expect(await promise).toBe(403);
});

test("revoking a device ends its stream and its credential", async () => {
  const phone = await pair();
  const stream = await fetch(`${lan}/api/event`, { headers: { authorization: basic(phone.token) } });
  const { devices } = await manage<RemoteStatus>("GET", "/api/remote");
  await manage("DELETE", `/api/remote/device/${devices.at(-1)!.id}`);
  await stream.text();
  expect(await status("/api/session", { authorization: basic(phone.token) })).toBe(401);
  expect(await status("/", { cookie: phone.cookie })).toBe(401);
});

test("a paired device cannot make a chat administrator", async () => {
  const phone = await pair();
  const headers = { authorization: basic(phone.token), "content-type": "application/json" };
  const { id } = await manage<{ id: string }>("POST", "/api/session", {});
  const response = await fetch(`${lan}/api/session/${id}/restart`, { method: "POST", headers, body: '{"elevated":true}' });
  expect(response.status).toBe(403);
});

// Over HTTP an administrator chat would need the Windows prompt, so the routes are asked directly.
test("a paired device cannot use a chat that runs as administrator", async () => {
  const store = new Store(join(root, "elevated.json"));
  const record = store.create("ses_elevated", root);
  record.elevated = true;
  const routes = createRoutes({ store, cwd: root } as unknown as RouteDeps);
  const ask = async (method: string, path: string, body: Record<string, unknown> = {}): Promise<unknown> => {
    for (const route of routes) {
      const match = route.method === method && route.pattern.exec(path);
      if (match) return route.handler({ params: match.slice(1), query: new URLSearchParams("cols=80"), body, device: true });
    }
    throw new Error(`No route: ${method} ${path}`);
  };
  const chat = `/api/session/${record.id}`;
  for (const [method, path] of [
    ["POST", `${chat}/prompt`],
    ["POST", `${chat}/command`],
    ["POST", `${chat}/shell`],
    ["POST", `${chat}/generate`],
    ["POST", `${chat}/compact`],
    ["POST", `${chat}/restart`],
    ["POST", `${chat}/permission/p/reply`],
    ["POST", `${chat}/form/f/reply`],
    ["GET", `${chat}/terminal`],
  ] as const) {
    await expect(ask(method, path)).rejects.toMatchObject({ status: 403 });
  }
  await expect(ask("POST", "/api/jobs/cancel", { sessionID: record.id, id: "job" })).rejects.toMatchObject({ status: 403 });
});
