/**
 * A stand-in `omp --mode rpc-ui` that replays one two-step turn, with an `ask` form for the prompt "ask", a turn held
 * open for "hold", a subagent for "spawn", a plan approval for "plan" and running work for "work". Every command it
 * receives is appended to `omp-commands.jsonl`.
 */

import { appendFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

type Frame = Record<string, unknown>;

const send = (frame: Frame): void => {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
};
const argument = (name: string): string | undefined => {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
};

const model = {
  provider: "fake",
  id: "fake-1",
  name: "Fake 1",
  contextWindow: 1000,
  maxTokens: 100,
  thinking: { efforts: ["Low", "High"] },
};
const usage = { input: 10, output: 7, reasoningTokens: 2, cacheRead: 1, cacheWrite: 1, cost: { total: 0.5 } };
const sessionId = argument("--session-id") ?? "01990000-0000-7000-8000-000000000000";
let planModeEnabled = false;
let todoPhases: Frame[] = [];
let answer: ((data: unknown) => void) | undefined;
let asking = false;
/** The RPC ID of a turn held open, and what was sent into it. */
let held: string | undefined;
let queued: { id: string; message: string }[] = [];
/** `/webchat-plan` came: the next approved plan is compacted for before it is carried out. */
let compactPlan = false;
/** `/webchat-terminal` came: the width each screen is drawn at, the chat's own under "". */
const screenCols = new Map<string, number>();

/** A `webchat.terminal` report, as `omp-terminal.ts` sends it: the chat's, or a subagent's. */
function screen(agent: string, changed: Record<string, string>, reset = false): void {
  const order = agent ? ["turn:0", "dock"] : ["welcome", "turn:0", "dock"];
  const statusText = JSON.stringify({ agent: agent || undefined, cols: screenCols.get(agent), order, changed, reset });
  send({ type: "extension_ui_request", id: "terminal", method: "setStatus", statusKey: "webchat.terminal", statusText });
}

function result(id: string, status: "completed" | "aborted"): void {
  send({ type: "prompt_result", id, agentInvoked: true, status });
}

function endHeld(): void {
  send({ type: "agent_end", isTerminal: true, messages: [] });
  if (held) result(held, "aborted");
  held = undefined;
}

/** A subagent's turn, forwarded as omp's `subagent_event` frames. */
function subagentTurn(text: string, attribution: "agent" | "user"): void {
  const forward = (event: Frame): void => send({ type: "subagent_event", payload: { id: "Probe", event } });
  forward({ type: "agent_start" });
  forward({ type: "message_start", message: { role: "user", attribution, content: text } });
  const message = assistant([{ type: "text", text: `did ${text}` }], "stop");
  forward({ type: "message_start", message: assistant([]) });
  forward({ type: "message_end", message });
  forward({ type: "turn_end", message, toolResults: [] });
  forward({ type: "agent_end" });
}

function roster(current: { provider: string; id: string }, status = "idle"): void {
  const entry = { name: "Probe", status, provider: current.provider, model: current.id };
  send({ type: "extension_ui_request", id: "roster", method: "setStatus", statusKey: "webchat.roster", statusText: JSON.stringify([entry]) });
}

function assistant(content: Frame[], stopReason?: string): Frame {
  return { role: "assistant", provider: model.provider, model: model.id, content, stopReason, usage };
}

function update(content: Frame[], event: Frame): void {
  const message = assistant(content);
  send({ type: "message_update", message, assistantMessageEvent: { ...event, partial: message } });
}

/** Stream one assistant message block by block. */
function step(blocks: Frame[], stopReason: string): Frame {
  const content: Frame[] = [];
  send({ type: "message_start", message: assistant([]) });
  blocks.forEach((block, contentIndex) => {
    content.push(block);
    if (block.type === "toolCall") {
      update(content, { type: "toolcall_start", contentIndex });
      update(content, { type: "toolcall_end", contentIndex, toolCall: block });
      return;
    }
    const kind = block.type === "thinking" ? "thinking" : "text";
    const text = String(block[kind]);
    update(content, { type: `${kind}_start`, contentIndex });
    update(content, { type: `${kind}_delta`, contentIndex, delta: text });
    update(content, { type: `${kind}_end`, contentIndex, content: text });
  });
  const message = assistant(content, stopReason);
  send({ type: "message_end", message });
  return message;
}

function tool(message: Frame, id: string, name: string, args: Frame, result: Frame): void {
  send({ type: "tool_execution_update", toolCallId: id, toolName: name, args, partialResult: result });
  send({ type: "tool_execution_end", toolCallId: id, toolName: name, result, isError: false });
  send({ type: "turn_end", message, toolResults: [] });
}

async function turn(id: string, text: string): Promise<void> {
  send({ type: "agent_start" });
  // A `/skill:` reaches the chat as a message of its own kind, holding the skill's text.
  const message = text.startsWith("/skill:")
    ? { role: "custom", customType: "skill-prompt", attribution: "user", content: "The whole skill", timestamp: 42 }
    : { role: "user", content: text, timestamp: 42 };
  send({ type: "message_start", message });
  if (text === "ask") {
    const args = {
      html: '<form><fieldset><legend>Pick</legend><label><input type="radio" name="s" value="a">A</label></fieldset></form>',
    };
    const message = step([{ type: "toolCall", id: "call-ask", name: "ask", arguments: args }], "toolUse");
    send({ type: "tool_execution_start", toolCallId: "call-ask", toolName: "ask", args });
    const reply = Promise.withResolvers<unknown>();
    answer = reply.resolve;
    send({ type: "extension_ui_request", id: "ui-1", method: "form", html: args.html });
    const data = await reply.promise;
    tool(message, "call-ask", "ask", args, {
      content: [{ type: "text", text: "answered" }],
      details: { answers: [{ name: "s", question: "Pick", answer: "a" }] },
    });
    step([{ type: "text", text: `got ${JSON.stringify(data)}` }], "stop");
  } else if (text === "plan") {
    const args = { command: "propose fix-it" };
    const message = step([{ type: "toolCall", id: "call-plan", name: "bash", arguments: args }], "toolUse");
    send({ type: "tool_execution_start", toolCallId: "call-plan", toolName: "bash", args });
    writeFileSync("fix-it-plan.md", "# The plan");
    const reply = Promise.withResolvers<unknown>();
    answer = reply.resolve;
    send({
      type: "extension_ui_request",
      id: "ui-plan",
      method: "select",
      title: "Plan approval",
      options: ["Approve and execute", "Refine plan"],
      planFilePath: resolve("fix-it-plan.md"),
    });
    await reply.promise;
    planModeEnabled = false;
    tool(message, "call-plan", "bash", args, { content: [{ type: "text", text: "Plan approved." }], details: {} });
    if (compactPlan) {
      // As the session extension does it: end this turn, compact, then hand over the plan.
      compactPlan = false;
      const status = (statusKey: string, statusText: string): void =>
        send({ type: "extension_ui_request", id: statusKey, method: "setStatus", statusKey, statusText });
      status("webchat.plan", "compacting");
      const aborted = { ...assistant([], "aborted"), errorMessage: "__omp.silent_abort__" };
      send({ type: "message_start", message: assistant([], "aborted") });
      send({ type: "message_end", message: aborted });
      send({ type: "turn_end", message: aborted, toolResults: [] });
      send({ type: "agent_end", isTerminal: true, messages: [] });
      send({ type: "manual_compaction_start" });
      status("webchat.compaction", JSON.stringify({ before: 1000, after: 100 }));
      send({ type: "manual_compaction_end", result: { summary: "distilled" }, aborted: false });
      status("webchat.plan", "executing");
      send({ type: "agent_start" });
      send({ type: "message_start", message: { role: "developer", synthetic: true, content: "Plan approved." } });
      step([{ type: "text", text: "Implemented." }], "stop");
    } else {
      // The plan is carried out in the same run, which the test holds open.
      held = id;
      return;
    }
  } else if (text === "work") {
    step([{ type: "text", text: "Working." }], "stop");
    const jobs = [
      { id: "bash-1", type: "bash", status: "running", label: "sleep", startTime: 1 },
      { id: "Probe", type: "task", status: "running", label: "Probe", startTime: 1 },
    ];
    send({ type: "extension_ui_request", id: "jobs", method: "setStatus", statusKey: "webchat.jobs", statusText: JSON.stringify(jobs) });
    send({ type: "subagent_lifecycle", payload: { id: "Probe", status: "started" } });
    roster(model, "running");
    const message = step([{ type: "toolCall", id: "call-wait", name: "wait", arguments: {} }], "toolUse");
    tool(message, "call-wait", "wait", {}, { content: [{ type: "text", text: "done" }] });
  } else if (text === "todo") {
    todoPhases = [{ name: "Build", tasks: [{ content: "Write it", status: "in_progress" }] }];
    step([{ type: "text", text: "Listed." }], "stop");
  } else if (text === "name") {
    step([{ type: "text", text: "Named." }], "stop");
    send({ type: "extension_ui_request", id: "title", method: "setStatus", statusKey: "webchat.title", statusText: "Fix the parser" });
  } else if (text === "spawn") {
    step([{ type: "text", text: "Spawned." }], "stop");
    send({ type: "subagent_lifecycle", payload: { id: "Probe", status: "started", sessionFile: resolve("Probe.jsonl") } });
    subagentTurn("Do the task", "agent");
    roster(model);
  } else {
    const args = { command: "echo hi", i: "Saying hi" };
    const message = step(
      [
        { type: "thinking", thinking: "Think." },
        { type: "text", text: "Running." },
        { type: "toolCall", id: "call-bash", name: "bash", arguments: args },
      ],
      "toolUse",
    );
    send({ type: "tool_execution_start", toolCallId: "call-bash", toolName: "bash", args });
    if (text === "watch") {
      const view = { rows: [{ depth: 0, text: "echo hi", active: true }], elapsedMs: 500 };
      const statusText = JSON.stringify({ id: "call-bash", view });
      send({ type: "extension_ui_request", id: "shell", method: "setStatus", statusKey: "webchat.shell", statusText });
    }
    tool(message, "call-bash", "bash", args, { content: [{ type: "text", text: "hi" }], details: {} });
    step([{ type: "text", text: "Done." }], "stop");
  }
  send({ type: "turn_end", message: assistant([], "stop"), toolResults: [] });
  send({ type: "agent_end", isTerminal: true, messages: [] });
  send({ type: "prompt_result", id, agentInvoked: true, status: "completed" });
}

function handle(command: Frame): void {
  const { id, type } = command;
  const reply = (data?: unknown): void => send({ type: "response", id, command: type, success: true, data });
  appendFileSync("omp-commands.jsonl", `${JSON.stringify(command)}\n`);
  switch (type) {
    case "negotiate_protocol":
      return reply({ protocolVersion: 2 });
    case "get_state":
      return reply({ todoPhases, model, sessionId, planModeEnabled, thinkingLevel: "low", isStreaming: false });
    case "get_available_models":
      return reply({ models: [model] });
    case "get_available_commands":
      return reply({ commands: [{ name: "plan", description: "Plan mode" }, { name: "tools" }] });
    case "get_session_lease":
      return reply({ held: [], unknown: [] });
    case "extension_ui_response":
      answer?.(command.data);
      return;
    case "btw": {
      if (asking) return send({ type: "response", id, command: type, success: false, error: "A side question is already running" });
      asking = true;
      const question = String(command.question);
      const turn = { question, answer: "", status: "running" };
      const first = { id: `btw-${String(id)}`, ...turn };
      const topic = command.recordId ? { ...first, id: String(command.recordId), status: "complete", followUps: [turn] } : first;
      send({ type: "btw_record", record: topic });
      reply({ record: topic });
      setTimeout(() => {
        asking = false;
        const settled =
          question === "fail"
            ? { ...turn, status: "error", error: "no model" }
            : { ...turn, answer: `answer to ${question}`, status: "complete" };
        send({ type: "btw_record", record: command.recordId ? { ...topic, followUps: [settled] } : { ...first, ...settled } });
      }, 20);
      return;
    }
    case "compact":
      send({ type: "extension_ui_request", id: "kept", method: "setStatus", statusKey: "webchat.compaction", statusText: JSON.stringify({ before: 1000, after: 100 }) });
      return reply({ summary: "kept" });
    case "abort_and_restore_queue":
      reply({ steering: queued, followUp: [] });
      for (const prompt of queued) result(prompt.id, "aborted");
      queued = [];
      return endHeld();
    case "abort_and_deliver_queue": {
      reply({ aborted: true });
      // As omp does: the cut turn's "aborted" covers the queued messages, before they are taken up.
      if (held) result(held, "aborted");
      for (const prompt of queued) result(prompt.id, "aborted");
      for (const prompt of queued) {
        send({ type: "message_start", message: { role: "user", content: prompt.message } });
        step([{ type: "text", text: "Read." }], "stop");
      }
      send({ type: "agent_end", isTerminal: true, messages: [] });
      queued = [];
      held = undefined;
      return;
    }
    case "prompt": {
      const message = String(command.message);
      if (message.startsWith("/plan ")) {
        planModeEnabled = message === "/plan on";
        send({ type: "command_output", text: `Plan mode ${planModeEnabled ? "on" : "off"}.` });
        return reply({ agentInvoked: false });
      }
      if (message.startsWith("/webchat-terminal ")) {
        const [, cols, json] = /^\S+ (\d+)(?: (.+))?$/.exec(message)!;
        const asked = json ? (JSON.parse(json) as { agent: string; transcript?: string }) : undefined;
        const agent = asked?.agent ?? "";
        screenCols.set(agent, Number(cols));
        reply({ agentInvoked: false });
        const history = asked ? { "turn:0": `${agent} from ${asked.transcript}` } : { welcome: `omp at ${cols}`, "turn:0": "hello" };
        screen(agent, { ...history, dock: "> " }, true);
        return;
      }
      if (message === "redraw" && screenCols.has("")) screen("", { dock: "working" });
      if (message === "redraw Probe" && screenCols.has("Probe")) screen("Probe", { dock: "working" });
      if (message.startsWith("/webchat-plan ")) {
        compactPlan = true;
        return reply({ agentInvoked: false });
      }
      if (message.startsWith("/webchat-revert ")) {
        const asked = JSON.parse(message.slice("/webchat-revert ".length)) as { request: string };
        reply({ agentInvoked: false });
        send({ type: "extension_ui_request", id: "revert", method: "setStatus", statusKey: "webchat.revert", statusText: JSON.stringify({ request: asked.request }) });
        return;
      }
      if (message.startsWith("/webchat-agent ")) {
        const asked = JSON.parse(message.slice("/webchat-agent ".length)) as {
          request: string;
          action: string;
          text?: string;
          provider?: string;
          modelId?: string;
        };
        reply({ agentInvoked: false });
        if (asked.action === "model") roster({ provider: asked.provider!, id: asked.modelId! });
        send({
          type: "extension_ui_request",
          id: "agent",
          method: "setStatus",
          statusKey: "webchat.agent",
          statusText: JSON.stringify({ request: asked.request, name: "Probe" }),
        });
        if (asked.action === "send") subagentTurn(asked.text!, "user");
        return;
      }
      reply();
      if (held) {
        queued.push({ id: String(id), message });
        // Shows up in the chat, so a test knows it arrived.
        send({ type: "command_output", text: `queued ${message}` });
        return;
      }
      if (message === "hold") {
        held = String(id);
        send({ type: "agent_start" });
        send({ type: "message_start", message: { role: "user", content: message } });
        return;
      }
      void turn(String(id), message);
      return;
    }
    default:
      return reply();
  }
}

send({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1, 2] });
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  const lines = buffer.split("\n");
  buffer = lines.pop()!;
  for (const line of lines) if (line.trim()) handle(JSON.parse(line) as Frame);
});
process.stdin.on("end", () => process.exit(0));
