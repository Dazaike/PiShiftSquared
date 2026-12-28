/**
 * Loaded into each omp the bridge starts (`--extension`). Does what omp's terminal does and its RPC
 * mode leaves out: names a new chat from its first prompt (`webchat.title` reports the name),
 * predicts the next message once a turn ends (`webchat.prediction`), reports what a compaction
 * kept (`webchat.compaction`), and on `/webchat-plan <plan url>` compacts the conversation before
 * the plan being approved is carried out (`webchat.plan` says how far that is, so the run is not
 * taken for over in between). It also reports what a `write` changed, writes a handoff document on
 * `/webchat-handoff` (`webchat.handoff`), notes things for the agent on `/webchat-note`, and offers
 * the `preview` tool (`webchat.preview`).
 *
 * The imports are omp's own modules, so the registry is the one the running session uses.
 */

import { readFile, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { renderHandoffPrompt } from "@oh-my-pi/pi-agent-core/compaction";
import { canCacheTurnEndSideTurn } from "@oh-my-pi/pi-catalog/compat/side-turn-cache";
import { settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgComposerPredictions, cfgComposerPredictionTimeoutMs } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import {
  COMPOSER_PREDICTION_MAX_TOKENS,
  COMPOSER_PREDICTION_USAGE_PURPOSE,
  composerPredictionCapFits,
  parseComposerPredictionReply,
  renderComposerPredictionPrompt,
} from "@oh-my-pi/pi-coding-agent/session/composer-prediction";
import { parseCardTitleReply } from "@oh-my-pi/pi-coding-agent/utils/title-card";
import { writePatch } from "./changes";

const INTERVAL_MS = 1000;
const NAMING_TIMEOUT_MS = 15_000;
const HANDOFF_TIMEOUT_MS = 600_000;
/** A `write` of a bigger file than this isn't offered for review. */
const TRACKED_BYTES = 512 * 1024;
const PROMPT = `<title-request>
Session UI request, not from the user. Your main reply continues separately; NEVER start on the task here.
Name this session with a 3-6 word title for the user's goal, informed by the user's request and your reasoning so far.
- Title: imperative phrase built from the user's own key words: the feature, component, or error they name.
- No task to name (greeting, acknowledgement, gibberish)? Answer \`<title/>\`.
- No quotes, trailing punctuation, or explanation.
Output exactly one line: \`<title>Fix flaky park tests</title>\` (your own title), or \`<title/>\`.
</title-request>`;

/** What the terminal tells the summarizer to keep when a plan is approved with compaction. */
const distill = (planFilePath: string): string => `Prepare to execute approved plan.

MUST distill plan-mode discussion.
Preserve:
- Plan rationale; explicitly rejected alternatives.
- Key decisions; driving constraints.
- Discovered files, symbols, code paths executor needs.
- User preferences expressed during planning.

Drop:
- Tool-call noise (file reads, searches) if result captured in plan or plan-mode discussion.
- Superseded plan drafts.
- Context restated in plan file.

Approved plan file: \`${planFilePath}\`; authoritative source of truth. MUST preserve this durable path; the plan body is re-inlined for the executor after compaction, so NEVER restate it in the summary.`;

/** The parts of omp's `AgentSession` used here. */
interface Session {
  sessionName?: string;
  model?: Parameters<typeof canCacheTurnEndSideTurn>[0];
  runEphemeralTurn: (args: {
    promptText: string;
    signal: AbortSignal;
    maxTokens?: number;
    minimizeEffort?: boolean;
    purpose?: string;
  }) => Promise<{ replyText: string }>;
  generateTitle: (text: string) => Promise<string | null>;
  setSessionName: (name: string, source: "auto") => Promise<boolean>;
  getPlanModeState: () => { enabled?: boolean } | undefined;
  markPlanInternalAbortPending: () => void;
  clearPlanInternalAbortPending: () => void;
  abort: (options: { goalReason: "internal" }) => Promise<void>;
  compact: (instructions: undefined, options: { internalGuidance: string; suppressContinuation: true }) => Promise<unknown>;
  prompt: (text: string, options: { synthetic: true }) => Promise<unknown>;
  followUp: (text: string, images: undefined, options: { synthetic: true }) => Promise<void>;
}

interface Registry {
  get: (id: string) => { session: Session | null } | undefined;
}

interface Context {
  hasUI?: boolean;
  cwd: string;
  ui?: { setStatus?: (key: string, text: string | undefined) => void };
}

interface Event {
  message?: {
    role?: string;
    attribution?: string;
    synthetic?: boolean;
    content?: string | { type?: string; text?: string }[];
  };
  compactionEntry?: { tokensBefore?: number; tokensAfter?: number };
  toolName?: string;
  toolCallId?: string;
  input?: { command?: unknown; path?: unknown; content?: unknown };
  details?: Record<string, unknown>;
  isError?: boolean;
  content?: { type?: string; text?: string }[];
  messages?: { role?: string; stopReason?: string }[];
  willContinue?: boolean;
}

interface Api {
  on: (event: string, handler: (event: Event, context: Context) => unknown) => void;
  registerCommand: (
    name: string,
    command: { description: string; handler: (args: string, context: Context) => Promise<void> },
  ) => void;
  registerTool: (tool: {
    name: string;
    label: string;
    description: string;
    parameters: unknown;
    loadMode: "essential";
    approval: "read";
    execute: (
      id: string,
      params: { target: string },
      signal: unknown,
      onUpdate: unknown,
      context: Context,
    ) => Promise<{ content: { type: "text"; text: string }[] }>;
  }) => void;
  sendMessage: (
    message: { customType: string; content: string; display: boolean },
    options: { deliverAs: "nextTurn" },
  ) => unknown;
  zod: { object: (shape: Record<string, unknown>) => unknown; string: () => unknown };
}

/** A text file's content, null if there is none; undefined if too big or not text. */
async function reviewable(path: string): Promise<string | null | undefined> {
  try {
    if ((await stat(path)).size > TRACKED_BYTES) return undefined;
    const text = await readFile(path, "utf8");
    return text.includes("\0") ? undefined : text;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined;
  }
}

/** The page `target` names, as the preview may open it: a page in the project, or a local server. */
async function previewUrl(cwd: string, target: string): Promise<string> {
  if (/^https?:\/\//i.test(target)) {
    const url = new URL(target);
    if (url.hostname !== "localhost" && url.hostname !== "127.0.0.1") {
      throw new Error("Only http://localhost and http://127.0.0.1 servers can be previewed.");
    }
    return url.href;
  }
  const full = resolve(cwd, target);
  const inside = relative(cwd, full);
  if (!inside || isAbsolute(inside) || inside.split(sep).some((part) => part.startsWith("."))) {
    throw new Error("The page has to be inside the project, outside any dot-folder.");
  }
  if (!/\.html?$/i.test(full)) throw new Error("Only .html and .htm files can be previewed.");
  if (!(await stat(full)).isFile()) throw new Error(`Not a file: ${target}`);
  return pathToFileURL(full).href;
}

export default function webchatSession(omp: Api): void {
  let latest: Context | undefined;
  let sent = "";
  let timer: NodeJS.Timeout | undefined;
  /** The newest prompt of an unnamed chat, until its reply begins. */
  let pending: string | undefined;
  let naming = false;
  /** The plan to compact for once its approval is through. */
  let approving: string | undefined;

  const publish = (context: Context | undefined): void => {
    if (!context?.ui?.setStatus) return;
    const registry = AgentRegistry.global() as Registry;
    const name = registry.get("Main")?.session?.sessionName;
    if (!name || name === sent) return;
    sent = name;
    context.ui.setStatus("webchat.title", name);
  };

  /** A side turn on the chat's own model; the small title model only if that fails. */
  const name = async (session: Session, text: string, context: Context): Promise<void> => {
    let title: string | null;
    try {
      const signal = AbortSignal.timeout(NAMING_TIMEOUT_MS);
      const { replyText } = await session.runEphemeralTurn({ promptText: PROMPT, signal });
      // Null is "no task yet" (a greeting): the next prompt tries again.
      title = parseCardTitleReply(replyText, "boring", text);
    } catch {
      title = await session.generateTitle(text);
    }
    if (!title || session.sessionName) return;
    await session.setSessionName(title, "auto");
    publish(context);
  };

  /** What the terminal does on "Approve and compact context": compact, then hand over the plan. */
  const compactThenExecute = async (session: Session, plan: string, approved: string, context: Context): Promise<void> => {
    const report = (state: "executing" | "cancelled"): void => context.ui?.setStatus?.("webchat.plan", state);
    // End the turn that proposed the plan, without it reading as an interrupt. `abort` stops the
    // agent before its first await, so the plan is not started on the old context.
    session.markPlanInternalAbortPending();
    try {
      await session.abort({ goalReason: "internal" });
    } finally {
      session.clearPlanInternalAbortPending();
    }
    try {
      await session.compact(undefined, { internalGuidance: distill(plan), suppressContinuation: true });
    } catch (error) {
      // Stopped by the user, who sends the next message. Anything else leaves the context as it was.
      if (error instanceof Error && error.name === "CompactionCancelledError") return report("cancelled");
      console.warn(`Compacting for the plan failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    report("executing");
    try {
      await session.prompt(approved, { synthetic: true });
    } catch (error) {
      // Something queued during the compaction got there first.
      if (error instanceof Error && error.name === "AgentBusyError") {
        await session.followUp(approved, undefined, { synthetic: true });
      } else {
        report("cancelled");
        throw error;
      }
    }
  };

  /** Each tracked `write` under way, with what its file held before. */
  const writes = new Map<string, { path: string; full: string; before: string | null }>();

  // omp's `write` reports no diff; subagents' writes count too, so there is no UI check.
  omp.on("tool_call", async ({ toolName, toolCallId, input }, context) => {
    const path = input?.path;
    if (toolName !== "write" || !toolCallId || typeof path !== "string" || path.includes("://")) return;
    if (typeof input?.content !== "string") return;
    const full = resolve(context.cwd, path);
    const before = await reviewable(full);
    if (before !== undefined) writes.set(toolCallId, { path, full, before });
  });

  omp.on("tool_result", async ({ toolCallId, details, isError }) => {
    const write = toolCallId ? writes.get(toolCallId) : undefined;
    if (!write) return;
    writes.delete(toolCallId!);
    if (isError) return;
    const after = await reviewable(write.full);
    if (typeof after !== "string") return;
    const webchatFile = writePatch(write.path, write.before, after);
    return webchatFile ? { details: { ...details, webchatFile } } : undefined;
  });

  omp.registerCommand("webchat-note", {
    description: "Note something for the agent (used by the web app)",
    handler: async (args, context) => {
      const { request, text } = JSON.parse(args) as { request: string; text: string };
      let error: string | undefined;
      try {
        // Idle, so it joins the context without starting a turn.
        await omp.sendMessage({ customType: "webchat.note", content: text, display: false }, { deliverAs: "nextTurn" });
      } catch (cause) {
        error = cause instanceof Error ? cause.message : String(cause);
      }
      context.ui?.setStatus?.("webchat.note", JSON.stringify({ request, error }));
    },
  });

  omp.registerCommand("webchat-handoff", {
    description: "Write a handoff document for a new chat (used by the web app)",
    handler: async (args, context) => {
      const { request, focus } = JSON.parse(args) as { request: string; focus?: string };
      let text: string | undefined;
      let error: string | undefined;
      try {
        const session = (AgentRegistry.global() as Registry).get("Main")?.session;
        if (!session) throw new Error("This chat has no session yet");
        const { replyText } = await session.runEphemeralTurn({
          promptText: renderHandoffPrompt(focus || undefined),
          purpose: "handoff",
          signal: AbortSignal.timeout(HANDOFF_TIMEOUT_MS),
        });
        if (!replyText.includes("## Goal")) throw new Error("The reply was not a handoff document");
        text = replyText.trim();
      } catch (cause) {
        error = cause instanceof Error ? cause.message : String(cause);
      }
      context.ui?.setStatus?.("webchat.handoff", JSON.stringify({ request, text, error }));
    },
  });

  let previews = 0;
  omp.registerTool({
    name: "preview",
    label: "Preview",
    description:
      "Show an HTML page to the user in PiShift²'s side panel. `target` is an existing .html file in the project (write it first), or the http://localhost URL of a dev server. The panel reloads itself as files change, so call this once per page.",
    parameters: omp.zod.object({ target: omp.zod.string() }),
    loadMode: "essential",
    approval: "read",
    execute: async (_id, { target }, _signal, _onUpdate, context) => {
      if (!context.hasUI) throw new Error("Preview can only be opened by the main agent.");
      const url = await previewUrl(context.cwd, target);
      context.ui?.setStatus?.("webchat.preview", JSON.stringify({ url, rev: ++previews }));
      return { content: [{ type: "text", text: `Showing ${url} to the user.` }] };
    },
  });

  omp.registerCommand("webchat-plan", {
    description: "Compact before the plan being approved is carried out",
    handler: async (args) => {
      approving = args.trim();
    },
  });

  // `propose` returns, with the plan to carry out, once the approval has left plan mode.
  omp.on("tool_result", ({ toolName, input, content }, context) => {
    if (!context.hasUI || !approving) return;
    if (toolName !== "propose" && !/^\s*propose\s/.test(String(input?.command))) return;
    const plan = approving;
    approving = undefined;
    const registry = AgentRegistry.global() as Registry;
    const session = registry.get("Main")?.session;
    const approved = content?.flatMap((part) => (part.type === "text" && part.text ? [part.text] : [])).join("\n");
    // Still planning: the approval did not take.
    if (!session || !approved || session.getPlanModeState()?.enabled) return;
    context.ui?.setStatus?.("webchat.plan", "compacting");
    void compactThenExecute(session, plan, approved, context).catch((error: unknown) =>
      console.warn(`Carrying out the plan failed: ${error instanceof Error ? error.message : String(error)}`),
    );
    return { content: [{ type: "text", text: "Plan approved." }] };
  });

  // Subagents load this extension too; only the main session, which has the UI, names and reports.
  omp.on("message_start", ({ message }, context) => {
    if (!context.hasUI || message?.role !== "user" || message.attribution !== "user" || message.synthetic) return;
    const content = message.content;
    pending =
      typeof content === "string"
        ? content
        : content?.flatMap((part) => (part.type === "text" && part.text ? [part.text] : [])).join("\n");
  });

  omp.on("message_update", (_event, context) => {
    if (!context.hasUI || !pending || naming) return;
    const registry = AgentRegistry.global() as Registry;
    const session = registry.get("Main")?.session;
    if (!session || session.sessionName) return;
    const text = pending;
    pending = undefined;
    naming = true;
    void name(session, text, context)
      .catch((error: unknown) => console.warn(`Naming the chat failed: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => {
        naming = false;
      });
  });

  /** The next-message request in flight; aborted once its turn is no longer the latest. */
  let predicting: AbortController | undefined;

  /** What the terminal offers as ghost text once a turn ends. */
  const predict = async (session: Session, context: Context): Promise<void> => {
    const abort = new AbortController();
    predicting = abort;
    try {
      const { replyText } = await session.runEphemeralTurn({
        promptText: renderComposerPredictionPrompt(),
        maxTokens: composerPredictionCapFits(session as never) ? COMPOSER_PREDICTION_MAX_TOKENS : undefined,
        minimizeEffort: true,
        purpose: COMPOSER_PREDICTION_USAGE_PURPOSE,
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(cfgComposerPredictionTimeoutMs.get(settings))]),
      });
      const text = parseComposerPredictionReply(replyText, false)?.[0];
      if (text && !abort.signal.aborted) context.ui?.setStatus?.("webchat.prediction", text);
    } catch (error) {
      if (!abort.signal.aborted) console.warn(`Predicting the next message failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  // Whatever changes the conversation makes the last guess stale.
  for (const event of ["agent_start", "session_switch", "session_branch", "session_tree", "session_compact"]) {
    omp.on(event, (_event, context) => {
      if (!context.hasUI) return;
      predicting?.abort();
      context.ui?.setStatus?.("webchat.prediction", undefined);
    });
  }

  omp.on("agent_end", ({ messages, willContinue }, context) => {
    if (!context.hasUI || willContinue || !cfgComposerPredictions.get(settings)) return;
    const stop = messages?.findLast((message) => message.role === "assistant")?.stopReason;
    if (!stop || stop === "aborted" || stop === "error") return;
    const registry = AgentRegistry.global() as Registry;
    const session = registry.get("Main")?.session;
    // A side turn that can't read the prompt cache would be billed for the whole conversation.
    if (session?.model && canCacheTurnEndSideTurn(session.model)) void predict(session, context);
  });

  const watch = (_event: Event, context: Context): void => {
    if (!context.hasUI) return;
    latest = context;
    publish(context);
    if (timer) return;
    // `/rename` can come while nothing else happens.
    timer = setInterval(() => publish(latest), INTERVAL_MS);
    timer.unref?.();
  };
  for (const event of ["session_start", "session_switch", "agent_end"]) omp.on(event, watch);

  omp.on("session_compact", ({ compactionEntry }, context) => {
    const before = compactionEntry?.tokensBefore;
    const after = compactionEntry?.tokensAfter;
    if (!context.hasUI || typeof before !== "number" || typeof after !== "number") return;
    context.ui?.setStatus?.("webchat.compaction", JSON.stringify({ before, after }));
  });
}
