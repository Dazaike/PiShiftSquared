import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startBridge, type Bridge } from "./bridge";
import { Catalog } from "./catalog";
import { uuidV7 } from "./ids";
import { Live } from "./live";
import { Processes, spared } from "./processes";
import { Store } from "./store";
import type { TerminalUpdate } from "./terminal";
import { newer, Updates } from "./updates";
import type { EventData, EventType, FormInfo, Message, SessionInfo, WireEvent } from "./wire";

interface Page {
  data: Message[];
  cursor: { previous?: string; next?: string };
}
interface Forms {
  data: FormInfo[];
}

const root = mkdtempSync(join(tmpdir(), "webchat-test-"));
const authorization = `Basic ${Buffer.from("opencode:secret").toString("base64")}`;

let bridge: Bridge;
let base: string;
const events: WireEvent[] = [];
const waiting = new Set<() => void>();
const stream = new AbortController();

beforeAll(async () => {
  mkdirSync(join(root, "ui"));
  writeFileSync(join(root, "ui", "index.html"), "<!doctype html>");
  bridge = await startBridge({
    cwd: root,
    port: 0,
    ui: join(root, "ui"),
    token: "secret",
    ompCommand: [process.execPath, join(import.meta.dirname, "test", "fake-omp.ts")],
    stateFile: join(root, "state.json"),
  });
  base = new URL(bridge.url).origin;

  const response = await fetch(`${base}/api/event`, { headers: { authorization }, signal: stream.signal });
  void (async () => {
    let buffer = "";
    const decoder = new TextDecoder();
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      const frames = buffer.split("\n\n");
      buffer = frames.pop()!;
      for (const frame of frames) if (frame.startsWith("data: ")) events.push(JSON.parse(frame.slice(6)));
      for (const check of waiting) check();
    }
  })().catch(() => {});
});

afterAll(async () => {
  stream.abort();
  await bridge.close();
  rmSync(root, { recursive: true, force: true });
});

const sessionOf = (event: WireEvent): string | undefined =>
  event.type === "form.created" ? event.data.form.sessionID : "sessionID" in event.data ? event.data.sessionID : undefined;

/** The `nth` event of `type` a session publishes. */
function eventOf<K extends EventType>(sessionID: string, type: K, nth = 1): Promise<EventData[K]> {
  const { promise, resolve } = Promise.withResolvers<EventData[K]>();
  const check = (): void => {
    const hit = events.filter((event) => event.type === type && sessionOf(event) === sessionID)[nth - 1];
    if (!hit) return;
    waiting.delete(check);
    // `type` matched, so the payload is the one that type names.
    resolve(hit.data as EventData[K]);
  };
  waiting.add(check);
  check();
  return promise;
}

/** `T` is the response body the caller expects. */
async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const response = await fetch(base + path, {
    method,
    headers: { authorization, ...(body !== undefined && { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : undefined) as T };
}

async function newSession(): Promise<string> {
  const id = `ses_${uuidV7().replaceAll("-", "")}`;
  const created = await api<{ data: SessionInfo }>("POST", "/api/session", { id, location: { directory: root } });
  expect(created.body.data.id).toBe(id);
  return id;
}

test("a turn is published in OpenCode's order and reads back the same", async () => {
  const id = await newSession();
  const admitted = await api("POST", `/api/session/${id}/prompt`, { id: "msg_first", text: "hello\nworld" });
  expect(admitted.body.data).toMatchObject({ id: "msg_first", delivery: "steer", payload: { text: "hello\nworld" } });
  const retried = await api("POST", `/api/session/${id}/prompt`, { id: "msg_first", text: "hello\nworld" });
  expect(retried.body).toEqual(admitted.body);
  await eventOf(id, "session.execution.succeeded");
  expect((await eventOf(id, "session.renamed")).title).toBe("hello");

  const types = events
    .filter((event) => sessionOf(event) === id)
    .map((event) => event.type)
    .filter((type) => !/\.(delta|progress)$/.test(type) && type !== "session.renamed");
  expect(types).toEqual([
    "session.created",
    "session.inbox.enqueued",
    "session.execution.started",
    "session.inbox.delivered",
    "session.step.started",
    "session.step.first-token",
    "session.reasoning.started",
    "session.reasoning.ended",
    "session.text.started",
    "session.text.ended",
    "session.tool.input.started",
    "session.tool.input.ended",
    "session.tool.called",
    "session.step.streamed",
    "session.tool.success",
    "session.step.ended",
    "session.usage.updated",
    "session.step.started",
    "session.step.first-token",
    "session.text.started",
    "session.text.ended",
    "session.step.streamed",
    "session.step.ended",
    "session.usage.updated",
    "session.execution.succeeded",
  ]);

  const { data } = (await api<Page>("GET", `/api/session/${id}/message?order=asc`)).body;
  expect(data.map((message) => message.type)).toEqual(["user", "assistant", "assistant", "idle"]);
  expect(data[1]).toMatchObject({
    finish: "tool-calls",
    tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 1, write: 1 } },
    content: [
      { type: "reasoning", text: "Think." },
      { type: "text", text: "Running." },
      {
        type: "tool",
        name: "shell",
        state: {
          status: "completed",
          input: { command: "echo hi", description: "Saying hi" },
          metadata: { status: "exited", exit: 0, output: "hi" },
        },
      },
    ],
  });
  expect((await api("GET", `/api/session/${id}`)).body.data).toMatchObject({ title: "hello", cost: 1 });

  const first = (await api<Page>("GET", `/api/session/${id}/message?limit=3`)).body;
  const rest = (await api<Page>("GET", `/api/session/${id}/message?limit=3&cursor=${first.cursor.next}`)).body;
  const paged = [...first.data, ...rest.data].map((message) => message.id);
  expect(paged).toEqual(data.map((message) => message.id).reverse());
  const mixed = await api("GET", `/api/session/${id}/message?order=asc&cursor=${first.cursor.next}`);
  expect(mixed).toMatchObject({ status: 400, body: { _tag: "InvalidCursorError" } });
});

test("an ask form becomes an OpenCode form and the reply goes back as form data", async () => {
  const id = await newSession();
  await api("POST", `/api/session/${id}/prompt`, { text: "ask" });
  const { form } = await eventOf(id, "form.created");
  expect(form.fields).toMatchObject([
    { key: "s", type: "string", options: [{ value: "a", label: "A" }], custom: true },
  ]);
  expect((await api<Forms>("GET", `/api/session/${id}/form`)).body.data).toHaveLength(1);

  expect((await api("POST", `/api/session/${id}/form/${form.id}/reply`, { answer: { s: "a" } })).status).toBe(204);
  await eventOf(id, "session.execution.succeeded");
  const { data } = (await api<Page>("GET", `/api/session/${id}/message?order=asc`)).body;
  expect(data[1]).toMatchObject({
    content: [{ name: "question", state: { status: "completed", metadata: { answers: [["A"]] } } }],
  });
  expect(data[2]).toMatchObject({ content: [{ text: 'got {"s":"a"}' }] });
  expect((await api<Forms>("GET", `/api/session/${id}/form`)).body.data).toEqual([]);
});

test("switching agent runs /plan without leaking its output", async () => {
  const id = await newSession();
  expect((await api("POST", `/api/session/${id}/agent`, { agent: "plan" })).status).toBe(204);
  const { data } = (await api<Page>("GET", `/api/session/${id}/message`)).body;
  expect(data.map((message) => message.type)).toEqual(["agent-switched"]);
  await api("POST", `/api/session/${id}/command`, { name: "plan", text: "off" });
  await eventOf(id, "session.execution.succeeded");
  // The mode is read back from omp, which can land after the turn: the second switch is the one.
  await eventOf(id, "session.agent.selected", 2);
  const after = (await api<Page>("GET", `/api/session/${id}/message?order=asc`)).body.data;
  expect(after.map((message) => message.type)).toContain("user");
  expect((await api<{ data: SessionInfo }>("GET", `/api/session/${id}`)).body.data.agent).toBe("build");
});

test("rejects callers that are not the local web UI", async () => {
  expect((await fetch(`${base}/api/project`)).status).toBe(401);
  const wrong = await fetch(`${base}/api/project`, { headers: { authorization: "Basic bm9wZQ==" } });
  expect(wrong.status).toBe(401);
  expect(wrong.headers.get("www-authenticate")).toBeNull();

  const status = (headers: Record<string, string>): Promise<number> => {
    const { promise, resolve, reject } = Promise.withResolvers<number>();
    request(`${base}/api/info`, { headers: { authorization, ...headers } }, (response) => {
      response.resume();
      resolve(response.statusCode!);
    })
      .on("error", reject)
      .end();
    return promise;
  };
  expect(await status({ host: "evil.test" })).toBe(403);
  expect(await status({ origin: "http://evil.test" })).toBe(403);
  expect((await fetch(`${base}/api/session`, { method: "POST", headers: { authorization }, body: "{}" })).status).toBe(
    403,
  );

  const unknown = await api("GET", "/api/nope");
  expect(unknown).toMatchObject({ status: 404, body: { _tag: "NotFoundError" } });
});

// A release ships no web UI, and the app needs none.
test("starts without a web UI and serves the API alone", async () => {
  const bare = await startBridge({
    cwd: root,
    port: 0,
    token: "secret",
    ompCommand: [process.execPath, join(import.meta.dirname, "test", "fake-omp.ts")],
    stateFile: join(root, "bare-state.json"),
  });
  const origin = new URL(bare.url).origin;
  try {
    expect((await fetch(`${origin}/api/project`, { headers: { authorization } })).status).toBe(200);
    expect((await fetch(`${origin}/`)).status).toBe(404);
  } finally {
    await bare.close();
  }
});

/** What the fake omp was sent; it runs in the session's folder. */
const ompCommands = (): Record<string, unknown>[] =>
  readFileSync(join(root, "omp-commands.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);

const inboxOf = async (id: string): Promise<string[]> =>
  (await api<{ data: { id: string }[] }>("GET", `/api/session/${id}/inbox`)).body.data.map((item) => item.id);

test("the terminal panel reads the screen omp draws, then only what changed", async () => {
  const id = await newSession();
  const read = async (since: number) =>
    (await api<{ data: TerminalUpdate }>("GET", `/api/session/${id}/terminal?cols=80&since=${since}`)).body.data;
  const first = await read(0);
  expect(first.parts).toEqual([
    { id: "welcome", text: "omp at 80" },
    { id: "turn:0", text: "hello" },
    { id: "dock", text: "> " },
  ]);
  await api("POST", `/api/session/${id}/prompt`, { text: "redraw" });
  await eventOf(id, "session.terminal.updated", 2);
  expect(await read(first.version)).toMatchObject({ order: ["welcome", "turn:0", "dock"], parts: [{ id: "dock", text: "working" }] });
});

const readScreen = async (id: string, since = 0): Promise<TerminalUpdate> =>
  (await api<{ data: TerminalUpdate }>("GET", `/api/session/${id}/terminal?cols=80&since=${since}`)).body.data;

/** A chat with the subagent `Probe`, which has finished its turn. */
async function spawned(): Promise<{ id: string; child: string }> {
  const id = await newSession();
  await api("POST", `/api/session/${id}/prompt`, { text: "spawn" });
  await eventOf(id, "session.execution.succeeded");
  const children = await api<{ data: SessionInfo[] }>("GET", `/api/session?parentID=${id}`);
  return { id, child: children.body.data[0]!.id };
}

const drawnBy = (): string[] =>
  ompCommands()
    .map((command) => String(command.message))
    .filter((message) => message.startsWith("/webchat-"));

test("a subagent's terminal is drawn by its parent's omp, on a screen of its own", async () => {
  const { id, child } = await spawned();
  const parent = await readScreen(id);
  const first = await readScreen(child);
  expect(first.parts).toEqual([
    { id: "turn:0", text: `Probe from ${join(root, "Probe.jsonl")}` },
    { id: "dock", text: "> " },
  ]);

  // Looking at the subagent left the chat's screen as it was.
  expect(await readScreen(id, parent.version)).toEqual({ ...parent, parts: [] });
  expect(await readScreen(id)).toEqual(parent);

  const updates = (session: string) =>
    events.filter((event) => sessionOf(event) === session && event.type === "session.terminal.updated").length;
  const before = updates(id);
  await api("POST", `/api/session/${id}/prompt`, { text: "redraw Probe" });
  await eventOf(child, "session.terminal.updated", 2);
  expect(await readScreen(child, first.version)).toMatchObject({ order: ["turn:0", "dock"], parts: [{ id: "dock", text: "working" }] });
  expect(updates(id)).toBe(before);
});

test("a finished subagent is drawn from its transcript by a new omp, without reviving it", async () => {
  const { id, child } = await spawned();
  expect((await api("POST", `/api/session/${id}/restart`, {})).status).toBe(200);
  const sent = drawnBy().length;
  expect((await readScreen(child)).parts[0]).toEqual({ id: "turn:0", text: `Probe from ${join(root, "Probe.jsonl")}` });
  // Asked for its screen and nothing else: no prompt to it, no revival.
  expect(drawnBy().slice(sent)).toEqual([
    `/webchat-terminal 80 ${JSON.stringify({ agent: "Probe", transcript: join(root, "Probe.jsonl") })}`,
  ]);
  expect((await api("GET", `/api/session/${child}/message`)).status).toBe(200);
});

test("a skill that runs leaves the queue and reads as what was typed", async () => {
  const id = await newSession();
  await api("POST", `/api/session/${id}/prompt`, { id: "msg_skill", text: "/skill:push" });
  await eventOf(id, "session.execution.succeeded");
  expect((await eventOf(id, "session.inbox.delivered")).inboxID).toBe("msg_skill");
  expect(await inboxOf(id)).toEqual([]);
  const { data } = (await api<Page>("GET", `/api/session/${id}/message?order=asc`)).body;
  expect(data[0]).toMatchObject({ type: "user", text: "/skill:push" });
});

test("a running command's card reaches the chat with its progress", async () => {
  const id = await newSession();
  await api("POST", `/api/session/${id}/prompt`, { text: "watch" });
  await eventOf(id, "session.execution.succeeded");
  expect((await eventOf(id, "session.tool.progress")).metadata).toMatchObject({ status: "running" });
  const views = events.flatMap((event) =>
    event.type === "session.tool.progress" && sessionOf(event) === id && event.data.metadata.view ? [event.data.metadata.view] : [],
  );
  expect(views[0]).toEqual({ rows: [{ depth: 0, text: "echo hi", active: true }], elapsedMs: 500 });
});

test("a chat in no project gets a folder of its own, laid out as the app knows it", async () => {
  const { directory } = (await api<{ directory: string }>("POST", "/api/experimental/location/scratch", {})).body;
  expect(directory.replaceAll("\\", "/")).toMatch(/\/opencode\/scratch\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  expect(existsSync(directory)).toBe(true);
  rmSync(directory, { recursive: true });
});

test("side questions are answered one at a time, outside the chat", async () => {
  const id = await newSession();
  const ask = (prompt: string) => api<{ data?: { text: string }; message?: string }>("POST", `/api/session/${id}/generate`, { prompt });
  const [one, two] = await Promise.all([ask("one"), ask("two")]);
  expect([one.body.data?.text, two.body.data?.text]).toEqual(["answer to one", "answer to two"]);
  expect(await ask("fail")).toMatchObject({ status: 500, body: { message: "no model" } });
  expect((await api<Page>("GET", `/api/session/${id}/message`)).body.data).toEqual([]);
});

test("a stop holds queued messages instead of running or dropping them", async () => {
  const id = await newSession();
  await api("POST", `/api/session/${id}/prompt`, { id: "msg_hold_a", text: "hold" });
  await eventOf(id, "session.inbox.delivered");
  await api("POST", `/api/session/${id}/prompt`, { id: "msg_held_a", text: "queued", delivery: "queue" });
  await eventOf(id, "session.text.ended");
  expect(ompCommands().find((command) => command.message === "queued")).toMatchObject({ streamingBehavior: "followUp" });

  expect((await api("POST", `/api/session/${id}/interrupt`)).body).toEqual({ interrupted: true });
  await eventOf(id, "session.execution.interrupted");
  expect(await inboxOf(id)).toEqual(["msg_held_a"]);
});

test("a project keeps the name and colour given to it", async () => {
  const listed = async () => (await api<{ id: string; name: string; icon?: object }[]>("GET", "/api/project")).body[0]!;
  const { id, name } = await listed();
  const patched = await api("PATCH", `/api/project/${id}`, { name: " Parser ", icon: { color: "pink", override: "" } });
  expect(patched.body).toMatchObject({ data: { id, name: "Parser" } });
  expect(await listed()).toMatchObject({ name: "Parser", icon: { color: "pink" } });
  // An empty name goes back to the folder's.
  await api("PATCH", `/api/project/${id}`, { name: "" });
  expect(await listed()).toMatchObject({ name, icon: { color: "pink" } });
});

test("sending a queued message now cuts the turn and delivers it", async () => {
  const id = await newSession();
  await api("POST", `/api/session/${id}/prompt`, { id: "msg_hold_b", text: "hold" });
  await eventOf(id, "session.inbox.delivered");
  await api("POST", `/api/session/${id}/prompt`, { id: "msg_now_b", text: "now", delivery: "queue" });
  await eventOf(id, "session.text.ended");

  const before = ompCommands().filter((command) => command.type === "abort_and_deliver_queue").length;
  // Enter spammed: one abort, not one more on the reply to the message it just delivered.
  await Promise.all([1, 2].map(() => api("PATCH", `/api/session/${id}/inbox/msg_now_b`, { delivery: "steer" })));
  await eventOf(id, "session.execution.succeeded");
  expect(ompCommands().filter((command) => command.type === "abort_and_deliver_queue").length).toBe(before + 1);
  expect(await inboxOf(id)).toEqual([]);
  // It moved into the chat rather than being dropped.
  expect(events.filter((event) => event.type === "session.inbox.delivered" && sessionOf(event) === id)).toHaveLength(2);
});

test("a subagent is a child chat that takes prompts and a model of its own", async () => {
  const id = await newSession();
  await api("POST", `/api/session/${id}/prompt`, { text: "spawn" });
  await eventOf(id, "session.execution.succeeded");
  const children = await api<{ data: SessionInfo[] }>("GET", `/api/session?parentID=${id}`);
  expect(children.body.data).toMatchObject([{ parentID: id, title: "Probe" }]);
  const child = children.body.data[0]!.id;
  expect((await eventOf(child, "session.created")).parentID).toBe(id);
  const listed = await api<{ data: SessionInfo[] }>("GET", "/api/session?limit=200");
  expect(listed.body.data.map((session) => session.id)).not.toContain(child);

  const users = async (): Promise<string[]> => {
    const page = await api<Page>("GET", `/api/session/${child}/message?order=asc`);
    return page.body.data.flatMap((message) => (message.type === "user" ? [message.text] : []));
  };
  expect(await users()).toEqual(["Do the task"]);

  await api("POST", `/api/session/${child}/prompt`, { text: "more" });
  await eventOf(child, "session.execution.succeeded", 2);
  expect(await users()).toEqual(["Do the task", "more"]);

  await api("POST", `/api/session/${child}/model`, { model: { providerID: "fake", id: "fake-2", variant: "High" } });
  const prefix = "/webchat-agent ";
  const actions = ompCommands()
    .map((command) => String(command.message))
    .filter((message) => message.startsWith(prefix))
    .map((message) => {
      const asked: { action: string } = JSON.parse(message.slice(prefix.length));
      return asked.action;
    });
  expect(actions).toEqual(["send", "model"]);
  const info = await api<{ data: SessionInfo }>("GET", `/api/session/${child}`);
  expect(info.body.data.model).toMatchObject({ id: "fake-2" });
  const history = await api<Page>("GET", `/api/session/${child}/message`);
  expect(history.body.data.filter((message) => message.type === "model-switched")).toHaveLength(1);
  expect((await api("POST", `/api/session/${child}/compact`, {})).status).toBe(400);
});

test("a chat is named by its first prompt until omp names it, and omp is left to name it", async () => {
  const id = await newSession();
  await api("POST", `/api/session/${id}/prompt`, { text: "name" });
  expect((await eventOf(id, "session.renamed")).title).toBe("name");
  expect((await eventOf(id, "session.renamed", 2)).title).toBe("Fix the parser");
  expect(ompCommands().filter((command) => command.type === "set_session_name")).toEqual([]);
});

test("a compaction says what it kept", async () => {
  const id = await newSession();
  await api("POST", `/api/session/${id}/compact`, {});
  await eventOf(id, "session.compaction.ended");
  const { data } = (await api<Page>("GET", `/api/session/${id}/message`)).body;
  expect(data).toMatchObject([{ type: "compaction", summary: "kept", context: { before: 1000, after: 100 } }]);
});

test("a follow-up stays in the side question's topic", async () => {
  const id = await newSession();
  const ask = (body: object) => api<{ data: { text: string; topic: string } }>("POST", `/api/session/${id}/generate`, body);
  const first = (await ask({ prompt: "what" })).body.data;
  const second = (await ask({ prompt: "and then", topic: first.topic })).body.data;
  expect(second).toEqual({ text: "answer to and then", topic: first.topic });
  expect(ompCommands().findLast((command) => command.type === "btw")).toMatchObject({ recordId: first.topic });
});

test("a proposed plan is a file, and approving it leaves plan mode before the run ends", async () => {
  const id = await newSession();
  await api("POST", `/api/session/${id}/agent`, { agent: "plan" });
  await api("POST", `/api/session/${id}/prompt`, { text: "plan" });
  const { form } = await eventOf(id, "form.created");
  expect(form.metadata).toMatchObject({ plan: "fix-it-plan.md" });
  expect((await api("GET", `/api/session/${id}/plan/fix-it-plan.md`)).body).toEqual({ data: { text: "# The plan" } });
  expect((await api("GET", `/api/session/${id}/plan/..%2Fsecret`)).status).toBe(400);
  const parts = async (): Promise<unknown[]> => {
    const { data } = (await api<Page>("GET", `/api/session/${id}/message?order=asc`)).body;
    return data.flatMap((message) => (message.type === "assistant" ? message.content : []));
  };
  expect(await parts()).toMatchObject([{ name: "shell" }, { name: "plan", state: { input: { name: "fix-it-plan.md" } } }]);

  expect(form.fields[0]).toMatchObject({
    options: [{ value: "Approve and compact context" }, { value: "Approve and keep context" }, { value: "Refine plan" }],
  });
  await api("POST", `/api/session/${id}/form/${form.id}/reply`, { answer: { value: "Approve and keep context" } });
  expect((await eventOf(id, "session.agent.selected", 2)).agent).toBe("build");
  expect(events.some((event) => sessionOf(event) === id && event.type === "session.execution.succeeded")).toBe(false);
  await api("POST", `/api/session/${id}/interrupt`);
});

test("approving a plan with compaction compacts before it is carried out", async () => {
  const id = await newSession();
  await api("POST", `/api/session/${id}/agent`, { agent: "plan" });
  await api("POST", `/api/session/${id}/prompt`, { text: "plan" });
  const { form } = await eventOf(id, "form.created");
  await api("POST", `/api/session/${id}/form/${form.id}/reply`, { answer: { value: "Approve and compact context" } });
  // The turn that proposed the plan ends before compacting, without ending the run.
  await eventOf(id, "session.execution.succeeded");
  expect(ompCommands().some((command) => command.message === "/webchat-plan local://fix-it-plan.md")).toBe(true);
  expect((await eventOf(id, "session.agent.selected", 2)).agent).toBe("build");
  const { data } = (await api<Page>("GET", `/api/session/${id}/message?order=asc`)).body;
  // The fake says it all at once, so where the switch out of plan mode lands is chance.
  const after = data.slice(data.findIndex((message) => message.type === "compaction"));
  expect(after.filter((message) => message.type !== "agent-switched")).toMatchObject([
    { type: "compaction", status: "completed", context: { before: 1000, after: 100 } },
    { type: "assistant", content: [{ type: "text", text: "Implemented." }] },
    { type: "idle" },
  ]);
  expect(data.filter((message) => message.type === "assistant" && message.error)).toEqual([]);
});

test("running subagents and jobs are counted apart", async () => {
  const id = await newSession();
  await api("POST", `/api/session/${id}/prompt`, { text: "work" });
  await eventOf(id, "session.execution.succeeded");
  const counts = await api<{ data: Record<string, unknown> }>("GET", "/api/running");
  expect(counts.body.data[id]).toEqual({ agents: 1, jobs: 1 });
});

test("an omp with nothing to do for half an hour is stopped, one with a running job is kept", async () => {
  const store = new Store(join(root, "idle-state.json"));
  const command = [process.execPath, join(import.meta.dirname, "test", "fake-omp.ts")];
  const processes = new Processes(command, store);
  const catalog = new Catalog(command, processes);
  const live = new Live({ store, catalog, processes, command });
  const quiet = store.create("ses_quiet", root);
  const busy = store.create("ses_busy", root);
  await live.main(quiet).ensure();
  await live.main(busy).ensure();
  busy.jobs = [{ id: "bash-1", type: "bash", status: "running", label: "sleep", startTime: 1 }];

  expect(await live.releaseIdle()).toEqual([]);
  expect(await live.releaseIdle(Date.now() + 31 * 60_000)).toEqual(["ses_quiet"]);
  await live.close();
  await catalog.close();
});

test("stopping everything spares omp's daemon, other sessions' services, the app and the bridge", () => {
  const row = (parent: number, name = "x.exe") => ({ parent, name });
  // 2 is the daemon with a worker (3); 4 a service whose launcher has exited; 5 the chat's service.
  const table = new Map([
    [1, row(0, "powershell.exe")],
    [10, row(1, "bun.exe")],
    [11, row(1, "PiShiftSquared.exe")],
    [20, row(10, "omp.exe")],
    [2, row(20, "omp.exe")],
    [3, row(2, "omp.exe")],
    [4, row(999)],
    [5, row(2)],
    [6, row(20)],
  ]);
  const unit = (id: string, pid: number, owner: string) => ({ id, kind: "proc", label: id, state: "running", pids: [pid], owner });
  const kept = spared(table, [2], [unit("theirs", 4, "terminal"), unit("ours", 5, "mine")], new Map([["mine", "ses_1"]]), 10);
  expect([...kept].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 10, 11]);
});

test("files open from the session's folder only", async () => {
  mkdirSync(join(root, "sub"), { recursive: true });
  writeFileSync(join(root, "sub", "note.txt"), "hello file");
  const read = (path: string) =>
    fetch(`${base}/api/fs/read/${path}?location%5Bdirectory%5D=${encodeURIComponent(root)}`, { headers: { authorization } });
  const found = await read("sub/note.txt");
  expect([found.status, await found.text()]).toEqual([200, "hello file"]);
  expect((await read("sub/missing.txt")).status).toBe(404);
  expect((await read("sub")).status).toBe(404);
  expect((await read("..%2Fsecret.txt")).status).toBe(400);
});

test("the to-do list is what the running omp holds", async () => {
  const id = await newSession();
  const todos = async (): Promise<unknown> => (await api<{ data: unknown }>("GET", `/api/session/${id}/todo`)).body.data;
  expect(await todos()).toEqual([]);
  await api("POST", `/api/session/${id}/prompt`, { text: "todo" });
  await eventOf(id, "session.execution.succeeded");
  expect(await todos()).toEqual([{ name: "Build", tasks: [{ content: "Write it", status: "in_progress" }] }]);
});

/** Two answered prompts, `<key>_1` and `<key>_2`. */
async function twoTurns(key: string): Promise<string> {
  const id = await newSession();
  for (const turn of [1, 2]) {
    await api("POST", `/api/session/${id}/prompt`, { id: `${key}_${turn}`, text: `${key} ${turn}` });
    await eventOf(id, "session.execution.succeeded", turn);
  }
  return id;
}

const promptsOf = async (id: string): Promise<string[]> =>
  (await api<Page>("GET", `/api/session/${id}/message?order=asc`)).body.data.flatMap((message) =>
    message.type === "user" ? [message.text] : [],
  );

/** What the bridge asked omp to do about undo, and the prompts it sent, in order. */
const rewinds = (): string[] =>
  ompCommands().flatMap((command) => {
    const message = String(command.message);
    if (!message.startsWith("/webchat-revert ")) return command.type === "prompt" ? [message] : [];
    const asked: { action: string; at?: number; suffix?: string } = JSON.parse(message.slice("/webchat-revert ".length));
    return [[asked.action, asked.at, asked.suffix].filter((part) => part !== undefined).join(" ")];
  });

test("undo hides a prompt and what follows, and redo brings it back", async () => {
  const id = await twoTurns("msg_undo");
  const revert = async (): Promise<unknown> => (await api<{ data: SessionInfo }>("GET", `/api/session/${id}`)).body.data.revert;

  expect((await api("POST", `/api/session/${id}/revert/stage`, { messageID: "msg_undo_2" })).status).toBe(200);
  expect((await eventOf(id, "session.revert.staged")).revert).toEqual({ messageID: "msg_undo_2" });
  expect(await revert()).toEqual({ messageID: "msg_undo_2" });
  // omp is told which message by its own timestamp; the chat keeps it all for a redo.
  expect(rewinds().at(-1)).toStartWith("stage 42 ");
  expect(await promptsOf(id)).toEqual(["msg_undo 1", "msg_undo 2"]);

  expect((await api("DELETE", `/api/session/${id}/revert`)).status).toBe(204);
  await eventOf(id, "session.revert.cleared");
  expect(rewinds().at(-1)).toBe("clear");
  expect(await revert()).toBeUndefined();
  expect((await api("POST", `/api/session/${id}/revert/stage`, { messageID: "msg_nope" })).status).toBe(500);
});

test("a new prompt commits a staged undo before omp reads it", async () => {
  const id = await twoTurns("msg_redo");
  await api("POST", `/api/session/${id}/revert/stage`, { messageID: "msg_redo_2" });
  await api("POST", `/api/session/${id}/prompt`, { id: "msg_redo_3", text: "msg_redo 3" });
  expect((await eventOf(id, "session.revert.committed")).to).toBe("msg_redo_2");
  await eventOf(id, "session.execution.succeeded", 3);
  expect(rewinds().slice(-2)).toEqual(["commit", "msg_redo 3"]);
  expect(await promptsOf(id)).toEqual(["msg_redo 1", "msg_redo 3"]);
  expect((await api<{ data: SessionInfo }>("GET", `/api/session/${id}`)).body.data.revert).toBeUndefined();
});

test("only a later release counts as an update", () => {
  expect(newer("2.0.3", "2.0.2")).toBe(true);
  expect(newer("v2.1.0", "2.0.9")).toBe(true);
  expect(newer("19.8.14", "18.22.2")).toBe(true);
  expect(newer("2.0.10", "2.0.9")).toBe(true);
  expect(newer("2.0.2", "2.0.2")).toBe(false);
  expect(newer("2.0.1", "2.0.2")).toBe(false);
  expect(newer("1.9.9", "2.0.0")).toBe(false);
  expect(newer("latest", "2.0.0")).toBe(false);
});

test("an installed copy offers a newer release and refuses a download that fails its checksum", async () => {
  const install = join(root, "install");
  mkdirSync(install);
  writeFileSync(join(install, "package.json"), JSON.stringify({ version: "2.0.2" }));
  let tag = "v2.0.3";
  const updates = () =>
    new Updates({
      root: install,
      command: [process.execPath, "-e", "console.log('Current version: 1.2.3\\nAlready up to date')"],
      port: () => 0,
      ompUpdated: async () => {},
      fetch: (async (url: string) =>
        url.endsWith("/latest")
          ? Response.json({
              tag_name: tag,
              assets: [{ name: `PiShiftSquared-${tag.slice(1)}-windows-x64.zip`, browser_download_url: "https://example.test/zip", digest: `sha256:${"0".repeat(64)}` }],
            })
          : new Response("not the release")) as typeof fetch,
    });

  // A development checkout has no exe, so it never offers itself.
  expect((await updates().state()).app.available).toBe(false);
  writeFileSync(join(install, "PiShiftSquared.exe"), "");
  tag = "v2.0.2";
  expect((await updates().state()).app.available).toBe(false);
  tag = "v2.0.3";
  const installed = updates();
  const state = await installed.state();
  expect(state.app).toMatchObject({ current: "2.0.2", latest: "2.0.3", available: true });
  expect(state.omp).toMatchObject({ current: "1.2.3", available: false });
  expect(installed.start("omp")).toBe(false);
  expect(installed.start("app")).toBe(true);
  while ((await installed.state()).app.busy) await Bun.sleep(10);
  expect((await installed.state()).app.error).toContain("checksum");
});
