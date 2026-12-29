/** The running side of a session: its omp child, prompts, controls and dialogs. */

import { trackShell } from "./shells";
import { TerminalScreen, type TerminalReport } from "./terminal";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveTranscript } from "../src/main/transcript";
import { parseAskForm, toFormData } from "./ask";
import type { Catalog } from "./catalog";
import { ChildSession } from "./child";
import { readTodos } from "./history";
import { ascendingId } from "./ids";
import { DIALOG_METHODS, OmpProcess } from "./omp-process";
import { enqueue, errorText, markSteered, outgoing, rejectPrompt, runEnd, type Outgoing, type PromptInput } from "./pending";
import type { Processes } from "./processes";
import type { RevertCommand } from "./revert";
import type { SessionRecord, Store } from "./store";
import { Translator } from "./translate";
import {
  textOf,
  type AgentCommand,
  type AgentId,
  type CommandReply,
  type CompactionContext,
  type FormAnswer,
  type FormField,
  type InboxItem,
  type Job,
  type ModelRef,
  type OmpBtwTurn,
  type OmpFrame,
  type ShellView,
  type OmpMessage,
  type OmpState,
  type RosterEntry,
  type ShellInfo,
  type TodoPhase,
} from "./wire";

const COMPACT_TIMEOUT_MS = 600_000;
const AGENT_TIMEOUT_MS = 60_000;
/** A handoff document is a whole model turn over the chat. */
const HANDOFF_TIMEOUT_MS = 600_000;
const TITLE_LENGTH = 50;
/** How long a chat's omp may sit with nothing to do before it is stopped to free its memory. */
const IDLE_MS = 30 * 60_000;
const SWEEP_MS = 60_000;
const HELD_MESSAGE = "This session is open in another omp (a terminal?). Close it, then send again.";
// omp's RPC offers only the first of these and "Refine plan": its "Approve and execute" keeps the
// context, and compacting is left to the terminal. `omp-session.ts` does that part.
const OMP_APPROVE = "Approve and execute";
const APPROVE_COMPACT = "Approve and compact context";
const APPROVE_KEEP = "Approve and keep context";

export interface LiveContext {
  store: Store;
  catalog: Catalog;
  processes: Processes;
  /** omp executable and leading arguments. */
  command: string[];
}

type Dialog = { requestId: string; omp: OmpProcess } & (
  | { kind: "permission"; options: string[] }
  | { kind: "form"; respond: (answer: FormAnswer) => object | Promise<object> }
);

interface PendingPrompt {
  inboxID: string;
  outputs: string[];
  /** The request has gone to omp. */
  sent: boolean;
  /** The omp queue it went to, where cancelling it has to look. */
  queue?: "steering" | "followUp";
  /** The running reply was cut short so that omp takes this up now. */
  forced?: boolean;
}

/** One of a session's subagents, while the session's omp runs. */
export interface Subagent {
  record: SessionRecord;
  translator: Translator;
  /** Inbox IDs the agent has been sent; the rest of its inbox is held here. */
  inFlight: Set<string>;
}

/** A screen the Terminal panel reads: the chat's, or one of its subagents'. */
interface Panel {
  /** The chat or subagent drawn, under whose ID its updates go out. */
  record: SessionRecord;
  screen: TerminalScreen;
  /** The omp that was asked to draw it. */
  drawing?: OmpProcess;
}

interface BashResult {
  exitCode?: number;
  cancelled?: boolean;
  timedOut?: boolean;
  output?: string;
  truncated?: boolean;
}

export class LiveSession {
  private omp?: OmpProcess;
  private starting?: Promise<OmpProcess>;
  private readonly translator: Translator;
  private readonly dialogs = new Map<string, Dialog>();
  /** Prompts omp has been sent, or is about to be, and not finished, by RPC ID. */
  private readonly prompts = new Map<string, PendingPrompt>();
  private readonly shellCalls = new Map<string, { command: string; startTime: number }>();
  /** What omp is sent for each admitted prompt, by inbox ID; also answers a retried request. */
  private readonly accepted = new Map<string, Outgoing>();
  /** Prompts reach omp one at a time, in the order they were sent. */
  private submitting: Promise<void> = Promise.resolve();
  /** The side question omp is answering (`/btw`). */
  private side?: { question: string; done: PromiseWithResolvers<OmpBtwTurn & { id: string }> };
  private sideQueue: Promise<unknown> = Promise.resolve();
  /** By agent name. */
  private readonly children = new Map<string, Subagent>();
  /** The bridge's own slash commands awaiting their answer. */
  private readonly requests = new Map<string, PromiseWithResolvers<CommandReply>>();
  /** Above zero while the bridge runs its own slash command. */
  private quiet = 0;
  /** When it was last asked for something or heard from omp. */
  private lastActive = Date.now();
  /** The old omp on its way out; a new one waits, or it finds the chat still held. */
  private releasing?: Promise<void>;
  /** By agent name, the chat's own under "". Kept after omp stops: nothing changes without one. */
  private readonly panels = new Map<string, Panel>();

  constructor(
    private readonly context: LiveContext,
    readonly record: SessionRecord,
  ) {
    this.translator = new Translator(context.store, record, () => {
      if (this.omp) void this.sync(this.omp).catch((error) => console.warn(errorText(error)));
    });
  }

  prompt(input: PromptInput): InboxItem {
    const known = input.id ? this.accepted.get(input.id) : undefined;
    if (known) return known.item;
    const { store } = this.context;
    // Something new after an undo makes it final.
    void this.commitRevert();
    const messages = store.load(this.record);
    const next = outgoing(this.record.id, input);
    const untitled =
      !this.record.title && !this.record.inbox.length && !messages.some((message) => message.type === "user");
    // What a stop left in the tray goes first.
    this.resend();
    this.accepted.set(next.item.id, next);
    enqueue(store, next.item);
    if (untitled) {
      // Shown until omp names the chat. omp stays unnamed, or it never would.
      const title = input.text.trim().split("\n")[0]!.slice(0, TITLE_LENGTH);
      if (title) store.publish("session.renamed", { sessionID: this.record.id, title });
    }
    this.send(next.item.id);
    return next.item;
  }

  /** Pending messages omp doesn't have: held by a stop, or lost with its process. */
  private resend(): void {
    for (const item of this.record.inbox) {
      if (!this.prompts.has(`prompt-${item.id}`) && this.accepted.has(item.id)) this.send(item.id);
    }
  }

  private send(inboxID: string): void {
    // Claimed at once, so it doesn't count as held while it waits its turn.
    this.prompts.set(`prompt-${inboxID}`, { inboxID, outputs: [], sent: false });
    this.submitting = this.submitting
      .then(() => this.submit(inboxID))
      .catch((error) => console.warn(errorText(error)));
  }

  private async submit(id: string): Promise<void> {
    const rpcId = `prompt-${id}`;
    let omp: OmpProcess;
    try {
      omp = await this.process();
    } catch (error) {
      this.prompts.delete(rpcId);
      this.reject(id, errorText(error));
      return;
    }
    // Cancelled or stopped while it waited.
    const ticket = this.prompts.get(rpcId);
    const next = this.accepted.get(id);
    if (!ticket || !next || !this.record.inbox.some((entry) => entry.id === id)) {
      this.prompts.delete(rpcId);
      return;
    }
    ticket.sent = true;
    // The app's Follow-up behavior: read at the running turn's next break, or after it ends.
    const queued = this.record.inbox.find((entry) => entry.id === id)!.delivery === "queue";
    ticket.queue = queued ? "followUp" : "steering";
    try {
      const data = await omp.request<{ agentInvoked?: boolean } | undefined>({
        type: "prompt",
        id: rpcId,
        message: next.message,
        images: next.images.length ? next.images : undefined,
        // An idle omp ignores this.
        streamingBehavior: queued ? "followUp" : "steer",
      });
      if (data?.agentInvoked === false) this.completeLocal(rpcId);
    } catch (error) {
      this.prompts.delete(rpcId);
      this.reject(id, errorText(error));
    }
  }

  /** A slash command omp handled itself, without a model turn. */
  private completeLocal(rpcId: string): void {
    const prompt = this.prompts.get(rpcId);
    if (!prompt) return;
    this.prompts.delete(rpcId);
    const running = this.record.running;
    this.translator.startExecution();
    this.translator.deliver(prompt.inboxID, null);
    if (prompt.outputs.length) this.translator.appendText(prompt.outputs.join("\n"));
    if (!running) this.translator.finish();
  }

  private reject(inboxID: string, message: string): void {
    rejectPrompt(this.context.store, this.record, this.translator, inboxID, message);
  }

  private process(): Promise<OmpProcess> {
    this.lastActive = Date.now();
    if (this.omp) return Promise.resolve(this.omp);
    this.starting ??= this.start().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private spawn(args: string[]): Promise<OmpProcess> {
    return OmpProcess.start({
      command: this.record.elevated ? [process.execPath, ELEVATE, ...this.context.command] : this.context.command,
      args: [
        "--mode",
        "rpc-ui",
        "--extension",
        JOBS_EXTENSION,
        "--extension",
        AGENTS_EXTENSION,
        "--extension",
        SESSION_EXTENSION,
        "--extension",
        REVERT_EXTENSION,
        "--extension",
        TERMINAL_EXTENSION,
        "--extension",
        SHELL_EXTENSION,
        "--skill",
        PREVIEW_SKILL,
        ...args,
      ],
      cwd: this.record.directory,
      // An administrator start waits for the user to answer the Windows prompt.
      readyTimeoutMs: this.record.elevated ? 180_000 : undefined,
      started: (pid) => {
        this.context.processes.ran(this.record.id, this.record.ompId);
        this.context.processes.assign(this.record.id, pid);
      },
      onFrame: (frame, omp) => this.onFrame(frame, omp),
    });
  }

  /** The running omp's process ID. */
  get ompPid(): number | undefined {
    return this.omp?.pid;
  }

  private async start(): Promise<OmpProcess> {
    await this.releasing;
    const record = this.record;
    this.context.store.load(record);
    const saved = resolveTranscript(record.ompId, record.directory) !== null;
    if (saved && (await this.context.catalog.isHeld(record.directory, record.ompId))) throw new Error(HELD_MESSAGE);

    let omp: OmpProcess;
    let restore: { provider: string; modelId: string } | undefined;
    try {
      omp = await this.spawn(["--session-id", record.ompId]);
    } catch (error) {
      if (!/could not restore model/i.test(errorText(error))) throw error;
      const fallback = (await this.context.catalog.defaults(record.directory)).model;
      if (record.model) restore = { provider: record.model.providerID, modelId: record.model.id };
      else if (fallback) restore = { provider: fallback.provider, modelId: fallback.id };
      else throw error;
      omp = await this.spawn([]);
    }

    try {
      // A steer waits for the running command to finish instead of moving it to the background.
      await omp.request({ type: "set_interrupt_mode", mode: "wait" });
      await omp.request({ type: "set_subagent_subscription", level: "events" });
      if (restore) await omp.request({ type: "switch_session", sessionId: record.ompId, ...restore });
      if (saved) await this.sync(omp);
      else {
        // omp has nothing saved yet, so apply what was chosen when the session was created.
        if (record.model) await this.applyModel(omp, record.model);
        if (record.agent === "plan") await this.setPlanMode(omp, true);
      }
    } catch (error) {
      await omp.stop(false);
      throw error;
    }
    this.omp = omp;
    void omp.exit.then((code) => this.exited(omp, code));
    // Not awaited: the panel waits for the screen itself.
    for (const panel of this.panels.values()) {
      if (panel.screen.cols) void this.draw(omp, panel).catch((error) => panel.screen.fail(error));
    }
    return omp;
  }

  private exited(omp: OmpProcess, code: number | null): void {
    if (this.omp !== omp) return;
    this.omp = undefined;
    this.record.jobs = undefined;
    this.record.shells = undefined;
    this.shellCalls.clear();
    this.cancelDialogs();
    this.prompts.clear();
    this.translator.stopSpawned();
    this.dropRequests();
    if (!omp.stopping) this.translator.fail(`omp exited with code ${code}\n${omp.stderr.trim()}`);
  }

  /** Adopt what omp reports: it can move to a new session ID, leave plan mode or switch models. */
  private async sync(omp: OmpProcess): Promise<void> {
    const state = await omp.request<OmpState>({ type: "get_state" });
    const { store } = this.context;
    const record = this.record;
    if (state.sessionId && state.sessionId !== record.ompId) {
      store.setOmpId(record, state.sessionId);
      this.context.processes.ran(record.id, state.sessionId);
    }
    const agent: AgentId = state.planModeEnabled ? "plan" : "build";
    if (agent !== (record.agent ?? "build")) {
      store.publish("session.agent.selected", { sessionID: record.id, agent, previous: record.agent });
    }
    if (!state.model) return;
    const model = { id: state.model.id, providerID: state.model.provider, variant: state.thinkingLevel };
    if (!record.model) record.model = model;
    else if (record.model.id !== model.id || record.model.providerID !== model.providerID) {
      store.publish("session.model.selected", { sessionID: record.id, model, previous: record.model });
    }
  }

  private async applyModel(omp: OmpProcess, model: ModelRef): Promise<void> {
    await omp.request({
      type: "set_model",
      provider: model.providerID,
      modelId: model.id,
      thinkingLevel: model.variant,
    });
  }

  private async setPlanMode(omp: OmpProcess, on: boolean): Promise<void> {
    this.quiet++;
    try {
      await omp.request({
        type: "prompt",
        message: on ? "/plan on" : "/plan off",
        streamingBehavior: this.record.running ? "steer" : undefined,
      });
    } finally {
      this.quiet--;
    }
    const state = await omp.request<OmpState>({ type: "get_state" });
    if (Boolean(state.planModeEnabled) !== on) throw new Error("omp refused to change plan mode");
  }

  /**
   * The terminal of the chat, or of its subagent `agent`, at `cols` columns, starting omp when
   * there is none to draw it.
   */
  async terminal(cols: number, agent?: SessionRecord): Promise<TerminalScreen> {
    const key = agent?.agentName ?? "";
    let panel = this.panels.get(key);
    if (!panel) this.panels.set(key, (panel = { record: agent ?? this.record, screen: new TerminalScreen() }));
    const { screen } = panel;
    const stale = screen.cols !== cols || !screen.version;
    // Drawn by the running omp already, or by one since stopped: nothing has happened since.
    if (!stale && (!this.omp || panel.drawing === this.omp)) return screen;
    screen.resize(cols);
    const drawn = screen.drawn();
    drawn.catch(() => {});
    const running = this.omp;
    const omp = await this.process();
    // An omp started just now was asked as it started.
    if (running || panel.drawing !== omp) await this.draw(omp, panel);
    await drawn;
    return screen;
  }

  private async draw(omp: OmpProcess, panel: Panel): Promise<void> {
    panel.drawing = omp;
    const { record, screen } = panel;
    // A subagent has no omp of its own: its parent's draws it, from the transcript once it is gone.
    const agent = record.parent ? ` ${JSON.stringify({ agent: record.agentName, transcript: record.transcript })}` : "";
    this.quiet++;
    try {
      await omp.request({
        type: "prompt",
        message: `/webchat-terminal ${screen.cols}${agent}`,
        streamingBehavior: this.record.running ? "steer" : undefined,
      });
    } catch (error) {
      panel.drawing = undefined;
      throw error;
    } finally {
      this.quiet--;
    }
  }

  private onFrame(frame: OmpFrame, omp: OmpProcess): void {
    if (omp.stopping) return;
    // The screen's clock ticks on its own: it is no sign of work, so it leaves `lastActive` alone.
    if (frame.type === "extension_ui_request" && frame.statusKey === "webchat.terminal") {
      const report = JSON.parse(String(frame.statusText)) as TerminalReport;
      const panel = this.panels.get(report.agent ?? "");
      const version = panel?.screen.apply(report);
      if (version) this.context.store.publish("session.terminal.updated", { sessionID: panel!.record.id, version });
      return;
    }
    this.lastActive = Date.now();
    if (frame.type === "extension_ui_request" && frame.statusKey === "webchat.shell") {
      const { id, view } = JSON.parse(String(frame.statusText)) as { id: string; view: ShellView };
      // The call is the chat's, or else a subagent's.
      if (this.translator.shellView(id, view)) return;
      for (const child of this.children.values()) if (child.translator.shellView(id, view)) return;
      return;
    }
    // omp leaves plan mode as a plan is approved, and carries it out in the same run.
    if (
      this.record.agent === "plan" &&
      this.omp === omp &&
      (frame.type === "tool_execution_end" ||
        frame.type === "message_start" ||
        frame.type === "auto_compaction_start" ||
        frame.type === "manual_compaction_start")
    ) {
      void this.sync(omp).catch((error) => console.warn(errorText(error)));
    }
    if (frame.type.startsWith("tool_execution_")) trackShell((this.record.shells ??= new Map()), this.shellCalls, frame);
    switch (frame.type) {
      case "prompt_result": {
        const prompt = this.prompts.get(frame.id!);
        if (!prompt) return;
        const pending = this.record.inbox.some((item) => item.id === prompt.inboxID);
        const failure = (frame.error as { message?: string } | undefined) ?? {};
        if (frame.status === "error" && pending && !this.record.running) {
          this.prompts.delete(frame.id!);
          this.reject(prompt.inboxID, failure.message ?? "Request failed");
        } else if (frame.agentInvoked === false) this.completeLocal(frame.id!);
        else {
          this.prompts.delete(frame.id!);
          // omp calls a message it is about to deliver "aborted", after the turn it cut for it.
          if (frame.status === "aborted" && pending && !prompt.forced) {
            this.context.store.publish("session.inbox.cancelled", { sessionID: this.record.id, inboxID: prompt.inboxID });
          }
        }
        return;
      }
      case "command_output": {
        if (this.quiet || !frame.text) return;
        if (this.record.running) this.translator.appendText(frame.text);
        else [...this.prompts.values()].findLast((prompt) => prompt.sent)?.outputs.push(frame.text);
        return;
      }
      case "btw_record": {
        const record = frame.record;
        if (!record) return;
        const turn = record.followUps?.at(-1) ?? record;
        if (turn.status !== "running" && turn.question === this.side?.question) this.side.done.resolve({ ...turn, id: record.id });
        return;
      }
      case "subagent_lifecycle":
        this.adopt(frame.payload!.id, frame.payload!.sessionFile);
        return;
      case "subagent_event":
        this.childEvent(frame.payload!.id, frame.payload!.event!);
        return;
      case "extension_ui_request":
        if (frame.method === "setStatus" && frame.statusKey === "webchat.jobs") {
          this.record.jobs = JSON.parse(String(frame.statusText)) as Job[];
          this.translator.trackJobs(this.record.jobs);
        } else if (frame.method === "setStatus" && frame.statusKey === "webchat.roster") {
          this.roster(JSON.parse(String(frame.statusText)) as RosterEntry[]);
        } else if (frame.method === "setStatus" && COMMAND_REPLIES.has(String(frame.statusKey))) {
          this.answered(JSON.parse(String(frame.statusText)) as CommandReply & { name?: string });
        } else if (frame.method === "setStatus" && frame.statusKey === "webchat.preview") {
          const { url, rev } = JSON.parse(String(frame.statusText)) as { url: string; rev: number };
          this.context.store.publish("session.preview", { sessionID: this.record.id, url, rev });
        } else if (frame.method === "setStatus" && frame.statusKey === "webchat.title") {
          const title = frame.statusText;
          if (title && title !== this.record.title) {
            this.context.store.publish("session.renamed", { sessionID: this.record.id, title });
          }
        } else if (frame.method === "setStatus" && frame.statusKey === "webchat.prediction") {
          this.context.store.publish("session.prediction", { sessionID: this.record.id, text: frame.statusText ?? null });
        } else if (frame.method === "setStatus" && frame.statusKey === "webchat.compaction") {
          this.translator.compactionContext = JSON.parse(String(frame.statusText)) as CompactionContext;
        } else if (frame.method === "setStatus" && frame.statusKey === "webchat.plan") {
          // The turn that proposed the plan ends before compacting; the run goes on to carry it out.
          this.translator.holdRun = frame.statusText === "compacting";
          if (frame.statusText === "cancelled") this.translator.finish();
        } else this.onDialog(frame, omp);
        return;
      default:
        this.translator.handle(frame);
    }
  }

  private onDialog(frame: OmpFrame, omp: OmpProcess): void {
    if (frame.method === "cancel") {
      for (const [id, dialog] of this.dialogs) if (dialog.requestId === frame.targetId) this.closeDialog(id);
      return;
    }
    if (!DIALOG_METHODS[frame.method!]) return;
    const requestId = frame.id!;
    // Only sent after `set_ask_dialog`, which the bridge never enables.
    if (frame.method === "ask") {
      omp.send({ type: "extension_ui_response", id: requestId, cancelled: true });
      return;
    }
    if (frame.method === "select" && frame.approval && !frame.planFilePath) this.askPermission(frame, omp);
    else this.askForm(frame, omp);
  }

  private askPermission(frame: OmpFrame, omp: OmpProcess): void {
    const title = frame.title ?? "Allow tool";
    const [first, ...rest] = title.split("\n");
    const action = /^Allow tool: (\S+)/.exec(first!)?.[1] ?? first!;
    const resources = rest.map((line) => line.trim()).filter(Boolean);
    const options = frame.options ?? [];
    const callID = frame.parentToolCallId ?? frame.toolCallId;
    const messageID = callID ? this.translator.messageOf(callID) : undefined;
    const id = ascendingId("per");
    this.dialogs.set(id, { kind: "permission", requestId: frame.id!, omp, options });
    this.context.store.publish("permission.asked", {
      id,
      sessionID: this.record.id,
      action,
      resources: resources.length ? resources : [action],
      save: options.some((option) => option.includes("for this session")) ? ["*"] : undefined,
      metadata: {},
      source: callID && messageID ? { type: "tool", messageID, id: callID } : undefined,
      message: title,
    });
  }

  private askForm(frame: OmpFrame, omp: OmpProcess): void {
    const heading = (typeof frame.title === "string" ? frame.title : "Question").split("\n")[0]!;
    let options = frame.options?.map((value, index) => ({
      value,
      label: value,
      description: frame.optionDetails?.[index]?.description,
    }));
    let title = heading;
    let fields: FormField[];
    let respond: (answer: FormAnswer) => object | Promise<object>;
    let tool: { messageID: string; id: string } | undefined;
    let plan: string | undefined;

    if (frame.method === "form") {
      const form = parseAskForm(frame.html ?? "");
      title = "Questions";
      tool = this.translator.openCall("ask");
      fields = form.fields.length ? form.fields : [{ key: "_continue", type: "boolean", title: "Continue" }];
      respond = (answer) => ({ data: toFormData(form, answer) });
    } else if (frame.method === "confirm") {
      const message = typeof frame.message === "string" ? frame.message : undefined;
      fields = [{ key: "confirmed", type: "boolean", title: heading, description: message }];
      respond = (answer) => ({ confirmed: answer.confirmed === true });
    } else {
      respond = (answer) => ({ value: String(answer.value ?? "") });
      if (frame.planFilePath) {
        title = "Plan approval";
        const name = (plan = basename(frame.planFilePath));
        (this.record.plans ??= new Map()).set(name, frame.planFilePath);
        this.translator.planCard(name);
        if (options?.some((option) => option.value === OMP_APPROVE)) {
          options = options.flatMap((option) =>
            option.value === OMP_APPROVE
              ? [
                  { value: APPROVE_COMPACT, label: APPROVE_COMPACT, description: "Summarize this conversation, then execute" },
                  { value: APPROVE_KEEP, label: APPROVE_KEEP, description: "Execute with the whole conversation" },
                ]
              : [option],
          );
          respond = async (answer) => {
            const value = String(answer.value ?? "");
            // Told before the approval, omp compacts once that is through. If it can't be told, the plan still runs.
            if (value === APPROVE_COMPACT) {
              await omp
                .request({ type: "prompt", message: `/webchat-plan local://${name}`, streamingBehavior: "steer" })
                .catch((error) => console.warn(errorText(error)));
            }
            return { value: value === APPROVE_COMPACT || value === APPROVE_KEEP ? OMP_APPROVE : value };
          };
        }
      }
      fields = [
        frame.method === "select"
          ? { key: "value", type: "string", title: heading, options, custom: false, required: true }
          : { key: "value", type: "string", title: heading, placeholder: frame.placeholder, default: frame.prefill },
      ];
    }

    const id = ascendingId("frm");
    this.dialogs.set(id, { kind: "form", requestId: frame.id!, omp, respond });
    this.context.store.publish("form.created", {
      form: { id, sessionID: this.record.id, title, metadata: { kind: "question", tool, plan }, fields },
    });
  }

  private closeDialog(id: string): void {
    const dialog = this.dialogs.get(id);
    if (!dialog) return;
    this.dialogs.delete(id);
    const sessionID = this.record.id;
    if (dialog.kind === "form") this.context.store.publish("form.cancelled", { sessionID, id });
    else this.context.store.publish("permission.replied", { sessionID, requestID: id, reply: "reject" });
  }

  private answer(dialog: Dialog, response: object): void {
    dialog.omp.send({ type: "extension_ui_response", id: dialog.requestId, ...response });
  }

  private cancelDialogs(): void {
    for (const [id, dialog] of this.dialogs) {
      this.answer(dialog, { cancelled: true });
      this.closeDialog(id);
    }
  }

  replyPermission(id: string, decision: "once" | "always" | "reject"): boolean {
    const dialog = this.dialogs.get(id);
    if (dialog?.kind !== "permission") return false;
    this.dialogs.delete(id);
    const always = dialog.options.find((option) => option.includes("for this session"));
    const value = decision === "reject" ? "Deny" : ((decision === "always" && always) || dialog.options[0]!);
    this.answer(dialog, { value });
    this.context.store.publish("permission.replied", { sessionID: this.record.id, requestID: id, reply: decision });
    return true;
  }

  replyForm(id: string, answer: FormAnswer): boolean {
    const dialog = this.dialogs.get(id);
    if (dialog?.kind !== "form") return false;
    this.dialogs.delete(id);
    void Promise.resolve(dialog.respond(answer)).then((response) => this.answer(dialog, response));
    this.context.store.publish("form.replied", { sessionID: this.record.id, id, answer });
    return true;
  }

  cancelForm(id: string): boolean {
    const dialog = this.dialogs.get(id);
    if (dialog?.kind !== "form") return false;
    this.answer(dialog, { cancelled: true });
    this.closeDialog(id);
    return true;
  }

  async interrupt(): Promise<boolean> {
    const omp = this.omp;
    if (!omp || (!this.record.running && !this.prompts.size)) return false;
    this.translator.interruptRequested = true;
    this.cancelDialogs();
    // Queued messages stay in the tray, so their "aborted" results must not cancel them.
    for (const item of this.record.inbox) this.prompts.delete(`prompt-${item.id}`);
    // A plain abort would run what is queued at once.
    await omp.request({ type: "abort_and_restore_queue" });
    // An aborted run that was about to continue by itself emits no further `agent_end`.
    setTimeout(() => {
      if (this.omp !== omp || !this.translator.interruptRequested) return;
      omp.request<OmpState>({ type: "get_state" }).then(
        (state) => {
          if (!state.isStreaming && this.translator.interruptRequested) this.translator.finish();
        },
        () => {},
      );
    }, 1500).unref();
    return true;
  }

  async setModel(model: ModelRef): Promise<void> {
    this.context.store.load(this.record);
    const same = (): boolean => {
      const current = this.record.model;
      return current?.id === model.id && current.providerID === model.providerID && current.variant === model.variant;
    };
    if (same()) return;
    const omp = await this.process();
    const previous = this.record.model;
    await this.applyModel(omp, model);
    this.context.store.publish("session.model.selected", { sessionID: this.record.id, model, previous });
  }

  async setAgent(agent: AgentId): Promise<void> {
    this.context.store.load(this.record);
    if (agent === (this.record.agent ?? "build")) return;
    const omp = await this.process();
    // Starting omp may already have put it in the wanted mode.
    if (agent === (this.record.agent ?? "build")) return;
    const previous = this.record.agent;
    await this.setPlanMode(omp, agent === "plan");
    // A sync may have published it already.
    if (agent === (this.record.agent ?? "build")) return;
    this.context.store.publish("session.agent.selected", { sessionID: this.record.id, agent, previous });
  }

  async rename(title: string): Promise<void> {
    const omp = await this.process();
    await omp.request({ type: "set_session_name", name: title });
    this.context.store.publish("session.renamed", { sessionID: this.record.id, title });
  }

  async compact(inputID: string): Promise<void> {
    try {
      await this.commitRevert();
      const omp = await this.process();
      this.translator.compactionStarted("manual", inputID);
      const data = await omp.request<{ summary?: string } | undefined>({ type: "compact" }, COMPACT_TIMEOUT_MS);
      this.translator.compactionEnded(data?.summary ?? "");
    } catch (error) {
      this.context.store.load(this.record);
      this.translator.compactionStarted("manual", inputID);
      this.translator.compactionFailed(errorText(error));
    }
  }

  async shell(command: string): Promise<void> {
    await this.commitRevert();
    const omp = await this.process();
    const { store } = this.context;
    const sessionID = this.record.id;
    const shell: ShellInfo = {
      id: ascendingId("sh"),
      status: "running",
      command,
      cwd: this.record.directory,
      shell: "bash",
      file: "",
      metadata: {},
      time: { started: Date.now() },
    };
    store.publish("session.shell.started", { sessionID, shell });
    let result: BashResult;
    try {
      result = await omp.request<BashResult>({ type: "bash", command }, 0);
    } catch (error) {
      result = { output: errorText(error), cancelled: true };
    }
    const output = result.output ?? "";
    const size = Buffer.byteLength(output);
    store.publish("session.shell.ended", {
      sessionID,
      shell: {
        ...shell,
        status: result.timedOut ? "timeout" : result.cancelled ? "killed" : "exited",
        exit: result.exitCode,
        time: { started: shell.time.started, completed: Date.now() },
      },
      output: { output, cursor: size, size, truncated: result.truncated ?? false },
    });
  }

  /** Withdraw a queued prompt; a no-op once omp has taken it. */
  async cancelInbox(inboxID: string): Promise<void> {
    if (!this.record.inbox.some((entry) => entry.id === inboxID)) return;
    const ticket = this.prompts.get(`prompt-${inboxID}`);
    if (this.omp && ticket?.sent) {
      const data = await this.omp.request<{ removed?: boolean }>({
        type: "remove_queued_message",
        message: this.accepted.get(inboxID)?.message,
        queue: ticket.queue,
      });
      if (!data.removed) return;
    }
    this.prompts.delete(`prompt-${inboxID}`);
    this.context.store.publish("session.inbox.cancelled", { sessionID: this.record.id, inboxID });
  }

  /** Send a queued prompt now: it cuts the running reply and command short, as omp's empty Enter does. */
  async steerInbox(inboxID: string): Promise<void> {
    if (!markSteered(this.context.store, this.record, inboxID)) return;
    const prompt = this.prompts.get(`prompt-${inboxID}`);
    if (!prompt) return this.resend();
    const omp = this.omp;
    // Enter pressed again before omp has taken it: a second abort would cut the reply to it short.
    if (!omp || prompt.forced) return;
    // The abort delivers everything omp has queued, not only this prompt.
    const taken = [...this.prompts.values()].filter((ticket) => ticket.sent);
    for (const ticket of taken) ticket.forced = true;
    this.translator.interruptRequested = true;
    this.cancelDialogs();
    const data = await omp.request<{ aborted?: boolean }>({ type: "abort_and_deliver_queue" });
    if (data.aborted) return;
    // Nothing was streaming, so there is no interrupt to report.
    this.translator.interruptRequested = false;
    for (const ticket of taken) ticket.forced = false;
  }

  /**
   * Ask the session's model a side question, or follow up in `topic`; neither it nor the answer
   * joins the chat.
   */
  generate(question: string, topic?: string): Promise<{ text: string; topic: string }> {
    // omp answers one side question at a time.
    const answer = this.sideQueue.then(() => this.askSide(question.trim(), topic));
    this.sideQueue = answer.catch(() => {});
    return answer;
  }

  private async askSide(question: string, topic: string | undefined): Promise<{ text: string; topic: string }> {
    const omp = await this.process();
    const done = Promise.withResolvers<OmpBtwTurn & { id: string }>();
    done.promise.catch(() => {});
    // Set before the request: the finishing frame can share a stdout chunk with the response.
    this.side = { question, done };
    try {
      await omp.request({ type: "btw", question, recordId: topic, inject: false }, 0);
      const turn = await done.promise;
      if (turn.status !== "complete") throw new Error(turn.error || `Side question ${turn.status}`);
      return { text: turn.answer, topic: turn.id };
    } finally {
      this.side = undefined;
    }
  }

  /** The chat of one of this session's subagents, made on first sight. */
  adopt(name: string, transcript?: string): Subagent {
    const record = this.context.store.child(this.record, name, transcript);
    let child = this.children.get(name);
    if (!child) {
      child = { record, translator: new Translator(this.context.store, record, () => {}), inFlight: new Set() };
      this.children.set(name, child);
    }
    return child;
  }

  private childEvent(name: string, event: OmpFrame): void {
    const { record, translator } = this.adopt(name);
    const message = event.message as OmpMessage | undefined;
    // Its task, or more work from its parent: no prompt of ours delivers these.
    if (event.type === "message_start" && message?.role === "user" && message.attribution === "agent" && !message.synthetic) {
      const { store } = this.context;
      const text = textOf(message.content);
      if (!store.load(record).some((entry) => entry.type === "user" && entry.text === text)) {
        const { item } = outgoing(record.id, { text });
        enqueue(store, item);
        translator.startExecution();
        translator.deliver(item.id);
      }
    }
    translator.handle(event);
  }

  private roster(entries: RosterEntry[]): void {
    const { store } = this.context;
    for (const entry of entries) {
      const { record, translator } = this.adopt(entry.name, entry.sessionFile);
      // A stopped agent sends nothing more.
      if (entry.status === "aborted" || entry.status === "parked") translator.finish();
      store.load(record);
      record.agentStatus = entry.status;
      if (entry.provider && entry.model) {
        const model = { id: entry.model, providerID: entry.provider, variant: entry.thinking };
        const known = record.model;
        if (record.announced && known && (known.id !== model.id || known.providerID !== model.providerID)) {
          store.publish("session.model.selected", { sessionID: record.id, model, previous: known });
        } else record.model = model;
      }
      // Announced once its model is known, so clients show the right one.
      store.announce(record);
    }
  }

  private answered(reply: CommandReply & { name?: string }): void {
    const { request, name, error } = reply;
    if (!request) {
      if (error && name) this.children.get(name)?.translator.fail(error);
      return;
    }
    const pending = this.requests.get(request);
    if (error) pending?.reject(new Error(error));
    else pending?.resolve(reply);
  }

  /** Run one of the bridge's own slash commands and wait for its extension to answer. */
  private async run(
    name: "webchat-agent" | "webchat-revert" | "webchat-note" | "webchat-handoff",
    args: object,
    timeoutMs = AGENT_TIMEOUT_MS,
  ): Promise<CommandReply> {
    const omp = await this.process();
    const request = ascendingId("msg");
    const done = Promise.withResolvers<CommandReply>();
    done.promise.catch(() => {});
    this.requests.set(request, done);
    const timer = setTimeout(() => done.reject(new Error("omp did not answer")), timeoutMs);
    try {
      await omp.request({ type: "prompt", message: `/${name} ${JSON.stringify({ request, ...args })}` }, timeoutMs);
      return await done.promise;
    } finally {
      clearTimeout(timer);
      this.requests.delete(request);
    }
  }

  /** Have omp do something with one of its subagents. */
  async ask(command: Omit<AgentCommand, "request">): Promise<void> {
    await this.run("webchat-agent", command);
  }

  private async rewind(command: Omit<RevertCommand, "request">): Promise<void> {
    await this.run("webchat-revert", command);
  }

  /** Put `text` in the agent's context with its next turn, without starting one. */
  async note(text: string): Promise<void> {
    await this.run("webchat-note", { text });
  }

  /** A document a new chat can carry this one's work on from; this chat is left as it is. */
  async handoffDocument(focus: string | undefined): Promise<string> {
    const { text } = await this.run("webchat-handoff", { focus }, HANDOFF_TIMEOUT_MS);
    if (!text) throw new Error("omp wrote no handoff document");
    return text;
  }

  private async stopRun(): Promise<void> {
    if (!this.record.running) return;
    await this.interrupt();
    await this.waitIdle();
  }

  /**
   * Undo: omp leaves `messageID` and everything after it, and the chat hides them until redone or
   * committed. Files those turns changed stay as they are.
   */
  async stageRevert(messageID: string): Promise<void> {
    await this.stopRun();
    const { store } = this.context;
    const messages = store.load(this.record);
    const from = messages.findIndex((message) => message.id === messageID);
    if (messages[from]?.type !== "user") throw new Error(`Not a prompt of this chat: ${messageID}`);
    // omp never had a slash command it answered itself, or a prompt it refused.
    const target = messages.slice(from).find((message) => message.type === "user" && this.record.ompTimes?.get(message.id) !== null);
    // A message ID read from the transcript ends in omp's entry ID, after `msg_` and 12 of time.
    if (target) await this.rewind({ action: "stage", at: this.record.ompTimes?.get(target.id) ?? undefined, suffix: target.id.slice(16) });
    else if (this.record.revert) await this.rewind({ action: "clear" });
    store.publish("session.revert.staged", { sessionID: this.record.id, revert: { messageID } });
  }

  /** Redo: everything undone comes back. */
  async clearRevert(): Promise<void> {
    const { store } = this.context;
    store.load(this.record);
    if (!this.record.revert) return;
    await this.stopRun();
    await this.rewind({ action: "clear" });
    store.publish("session.revert.cleared", { sessionID: this.record.id });
  }

  /** What was undone leaves the chat for good: the app commits it, or something new follows. */
  commitRevert(): Promise<void> {
    const { store } = this.context;
    store.load(this.record);
    const to = this.record.revert;
    if (!to) return Promise.resolve();
    const sessionID = this.record.id;
    store.publish("session.revert.committed", { sessionID, to });
    // What has waited in the tray since before the undo goes with it, as in the app.
    for (const item of this.record.inbox.filter((item) => item.id >= to)) {
      store.publish("session.inbox.cancelled", { sessionID, inboxID: item.id });
    }
    // Ahead of whatever is sent next, so the session file says so too.
    this.submitting = this.submitting
      .then(() => this.rewind({ action: "commit" }))
      .catch((error) => console.warn(errorText(error)));
    return this.submitting;
  }

  /** omp is gone, and whatever was waiting on it. */
  private dropRequests(): void {
    for (const child of this.children.values()) {
      child.record.agentStatus = undefined;
      child.translator.shutdown();
    }
    this.children.clear();
    for (const request of this.requests.values()) request.reject(new Error("omp stopped"));
    this.side?.done.reject(new Error("omp stopped before answering"));
  }

  async waitIdle(): Promise<void> {
    if (!this.record.running && !this.prompts.size && !this.starting) return;
    await runEnd(this.context.store, this.record);
  }

  /** Cancel one of the running omp's jobs, or a subagent's turn; a slash command, so it works mid-turn. */
  async cancelJob(id: string): Promise<void> {
    if (!this.omp) return;
    if (this.record.jobs?.some((job) => job.id === id && job.status === "running")) {
      await this.omp.request({ type: "prompt", message: `/webchat-cancel-job ${id}` });
    } else if (this.children.get(id)?.record.running) {
      // Revived by a message, so it runs without a job.
      await this.ask({ name: id, action: "interrupt" });
    }
  }

  /** Start omp if it isn't running. */
  async ensure(): Promise<void> {
    await this.process();
  }

  /** The to-do list: what omp holds while it runs, else what its transcript last saved. */
  async todos(): Promise<TodoPhase[]> {
    if (this.omp) return (await this.omp.request<OmpState>({ type: "get_state" })).todoPhases ?? [];
    const path = resolveTranscript(this.record.ompId, this.record.directory);
    return path ? readTodos(path) : [];
  }

  /** Whether its omp has had nothing to do for half an hour: stopping it loses no work. */
  idle(now: number): boolean {
    const { record } = this;
    return Boolean(
      this.omp &&
        now - this.lastActive >= IDLE_MS &&
        !record.running &&
        !record.elevated &&
        !record.inbox.length &&
        !this.dialogs.size &&
        !this.side &&
        !this.requests.size &&
        !this.omp.waiting &&
        !record.jobs?.some((job) => job.status === "running") &&
        ![...(record.shells?.values() ?? [])].some((shell) => shell.foreground) &&
        ![...this.children.values()].some((child) => child.record.running || child.record.agentStatus === "running"),
    );
  }

  /** Stop omp, releasing the session for another process. */
  async release(): Promise<void> {
    await this.starting?.catch(() => {});
    const omp = this.omp;
    if (!omp) return;
    const running = this.record.running;
    this.cancelDialogs();
    this.translator.shutdown();
    this.translator.stopSpawned();
    this.dropRequests();
    this.omp = undefined;
    this.record.jobs = undefined;
    this.record.shells = undefined;
    this.shellCalls.clear();
    this.prompts.clear();
    this.releasing = omp.stop(running);
    await this.releasing;
  }
}

const ELEVATE = fileURLToPath(new URL("./elevate.ts", import.meta.url));
const JOBS_EXTENSION = fileURLToPath(new URL("./omp-jobs.ts", import.meta.url));
const AGENTS_EXTENSION = fileURLToPath(new URL("./omp-agents.ts", import.meta.url));
const SESSION_EXTENSION = fileURLToPath(new URL("./omp-session.ts", import.meta.url));
const PREVIEW_SKILL = fileURLToPath(new URL("./skills/pishift-preview", import.meta.url));
const COMMAND_REPLIES: ReadonlySet<string> = new Set(["webchat.agent", "webchat.revert", "webchat.note", "webchat.handoff"]);
const REVERT_EXTENSION = fileURLToPath(new URL("./omp-revert.ts", import.meta.url));
const TERMINAL_EXTENSION = fileURLToPath(new URL("./omp-terminal.ts", import.meta.url));
/** Loaded into each omp: reports a running command's card as omp's terminal draws it. */
const SHELL_EXTENSION = fileURLToPath(new URL("./omp-shell.ts", import.meta.url));

export class Live {
  private readonly sessions = new Map<string, LiveSession>();
  private readonly children = new Map<string, ChildSession>();
  private readonly sweep: NodeJS.Timeout;

  constructor(private readonly context: LiveContext) {
    this.sweep = setInterval(() => {
      this.releaseIdle().catch((error) => console.warn(errorText(error)));
    }, SWEEP_MS);
    this.sweep.unref();
  }

  /** A session's running side, whether it is a chat of its own or a subagent's. */
  session(record: SessionRecord): LiveSession | ChildSession {
    if (!record.parent) return this.main(record);
    let child = this.children.get(record.id);
    if (!child) {
      child = new ChildSession(this.context, record, () => this.main(this.context.store.root(record)));
      this.children.set(record.id, child);
    }
    return child;
  }

  /** For what only a chat with its own omp can do; `record` must not be a subagent's. */
  main(record: SessionRecord): LiveSession {
    let session = this.sessions.get(record.id);
    if (!session) {
      session = new LiveSession(this.context, record);
      this.sessions.set(record.id, session);
    }
    return session;
  }

  /** The process ID of a chat's running omp. */
  ompPid(sessionID: string): number | undefined {
    return this.sessions.get(sessionID)?.ompPid;
  }

  async release(sessionID: string): Promise<void> {
    await this.sessions.get(sessionID)?.release();
    this.sessions.delete(sessionID);
    this.children.delete(sessionID);
  }

  /** Stop a session's omp and start it again on the same chat, as administrator or not. */
  async restart(record: SessionRecord, elevated: boolean): Promise<void> {
    await this.release(record.id);
    const before = record.elevated;
    record.elevated = elevated;
    try {
      await this.main(record).ensure();
    } catch (error) {
      // Declined at the prompt: the next send starts it as it was.
      record.elevated = before;
      await this.release(record.id);
      throw error;
    }
  }

  /** Stop every idle chat's omp; the next message starts it again. Returns their session IDs. */
  async releaseIdle(now = Date.now()): Promise<string[]> {
    const idle = [...this.sessions].filter(([, session]) => session.idle(now)).map(([id]) => id);
    await Promise.all(idle.map((id) => this.sessions.get(id)!.release()));
    return idle;
  }

  async close(): Promise<void> {
    clearInterval(this.sweep);
    await Promise.all([...this.sessions.keys()].map((id) => this.release(id)));
  }
}
