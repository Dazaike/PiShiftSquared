/**
 * Loaded into each omp the bridge starts (`--extension`). Does what omp's terminal does and its RPC
 * mode leaves out: names a new chat from its first prompt (`webchat.title` reports the name),
 * reports what a compaction kept (`webchat.compaction`), and on `/webchat-plan <plan url>` compacts
 * the conversation before the plan being approved is carried out (`webchat.plan` says how far that
 * is, so the run is not taken for over in between).
 *
 * The imports are omp's own modules, so the registry is the one the running session uses.
 */

import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { parseCardTitleReply } from "@oh-my-pi/pi-coding-agent/utils/title-card";

const INTERVAL_MS = 1000;
const NAMING_TIMEOUT_MS = 15_000;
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
  runEphemeralTurn: (args: { promptText: string; signal: AbortSignal }) => Promise<{ replyText: string }>;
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
  input?: { command?: unknown };
  content?: { type?: string; text?: string }[];
}

interface Api {
  on: (event: string, handler: (event: Event, context: Context) => unknown) => void;
  registerCommand: (name: string, command: { description: string; handler: (args: string) => Promise<void> }) => void;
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
