/** omp RPC events -> OpenCode session events, one translator per session. */

import { changeKey, runChanges } from "./changes";
import { ascendingId } from "./ids";
import type { SessionRecord, Store } from "./store";
import { describeTool, nameSettled, shellCards, toolContent, toolMetadata } from "./tools";
import {
  measured,
  SILENT_ABORT,
  textOf,
  toFinish,
  type CompactionContext,
  toTokens,
  type Job,
  type ModelRef,
  type OmpBlock,
  type OmpFrame,
  type OmpMessage,
  type OmpStreamEvent,
  type OmpToolResult,
  type SessionError,
  type ShellView,
  type ToolContent,
} from "./wire";

/** Models that think in silence and then send the whole summary at once. */
const LUMPED_THINKING = /(sonnet|opus)-5-6/;

type BlockKind = "text" | "reasoning";

interface Block {
  kind: BlockKind;
  ordinal: number;
  text: string;
  open: boolean;
  /** A thought arriving in one burst, published only once whole. */
  held?: boolean;
}

interface Step {
  id: string;
  counts: Record<BlockKind, number>;
  /** Streamed blocks by omp `contentIndex`. */
  blocks: Map<number, Block>;
  firstToken: boolean;
  /** `step.ended` or `step.failed` has been published. */
  done: boolean;
  message?: OmpMessage;
}

/** A `task` call that has returned while omp still runs its subagents. */
interface Spawned {
  messageID: string;
  content: ToolContent[];
  /** Jobs not yet over, each with whether the job list has named it. */
  open: Map<string, boolean>;
  failure?: "failed" | "cancelled";
}

interface Call {
  id: string;
  messageID: string;
  ompName: string;
  args: Record<string, unknown>;
  intent?: string;
  state: "announced" | "called" | "done";
  /** What it has produced so far, and its card as omp's terminal draws it. */
  partial?: OmpToolResult;
  view?: ShellView;
}

/** The jobs a `task` call left running, if it did. */
function asyncJobs(result: OmpToolResult | undefined): string[] | undefined {
  const job = (result?.details as { async?: { state?: string; jobId?: string; jobIds?: string[] } } | undefined)?.async;
  if (job?.state !== "running") return undefined;
  const ids = job.jobIds ?? (job.jobId ? [job.jobId] : []);
  return ids.length ? ids : undefined;
}

export class Translator {
  interruptRequested = false;
  /** What the running compaction kept, as omp's extension reports it before the compaction ends. */
  compactionContext?: CompactionContext;
  /** The turn may end without the run being over: an approved plan is carried out after compacting. */
  holdRun = false;
  private step?: Step;
  /** When the model was last asked for a step that has shown nothing yet. */
  private askedAt?: number;
  private lastError?: SessionError;
  private compacting?: "auto" | "manual";
  private readonly calls = new Map<string, Call>();
  /** Outlives the execution that spawned them, so `reset` leaves it alone. */
  private readonly spawned = new Map<string, Spawned>();

  constructor(
    private readonly store: Store,
    private readonly record: SessionRecord,
    /** Called after every execution ends. */
    private readonly onIdle: () => void,
  ) {}

  private get sessionID(): string {
    return this.record.id;
  }

  startExecution(): void {
    if (this.record.running) return;
    this.lastError = undefined;
    this.store.publish("session.execution.started", { sessionID: this.sessionID });
  }

  /**
   * Move a pending prompt into the transcript; without an ID, the one omp takes next. `at` is omp's
   * timestamp of it, to find it again for an undo, or null when omp never kept it.
   */
  deliver(inboxID?: string, at?: number | null): void {
    const inbox = this.record.inbox;
    const item = inboxID ? inbox.find((entry) => entry.id === inboxID) : inbox[0];
    if (!item) return;
    if (at !== undefined) (this.record.ompTimes ??= new Map()).set(item.id, at);
    this.store.publish("session.inbox.delivered", { sessionID: this.sessionID, inboxID: item.id });
  }

  handle(frame: OmpFrame): void {
    switch (frame.type) {
      case "agent_start":
        this.startExecution();
        return;
      case "turn_start":
        this.askedAt = Date.now();
        return;
      case "message_start": {
        const message = frame.message as OmpMessage;
        const typed = message.role === "user" && !message.synthetic && message.attribution !== "agent";
        // A `/skill:` the user ran arrives as a message of its own kind.
        const skill = message.role === "custom" && message.customType === "skill-prompt" && message.attribution === "user";
        if (typed || skill) {
          // A queued message being taken up means an earlier interrupt is over.
          this.interruptRequested = false;
          this.startExecution();
          this.deliver(undefined, message.timestamp);
        } else if (message.role === "assistant" && !this.holdRun) this.beginStep(message);
        return;
      }
      case "message_update":
        if (frame.assistantMessageEvent) this.stream(frame.assistantMessageEvent);
        return;
      case "message_end": {
        const message = frame.message as OmpMessage;
        if (message.role === "assistant" && message.errorMessage !== SILENT_ABORT) this.endMessage(message);
        return;
      }
      case "turn_end":
        if (this.step && !this.step.done) this.endStep(this.step, frame.message as OmpMessage | undefined);
        return;
      case "agent_end":
        // Only waiting on background jobs isn't working; a job's result starts the next turn.
        if (!this.holdRun && (frame.isTerminal !== false || frame.awaitingAsyncWork)) this.finish();
        return;
      case "tool_execution_start": {
        const id = frame.toolCallId!;
        const call = this.calls.get(id);
        if (!call) {
          this.call({ type: "toolCall", id, name: frame.toolName, arguments: frame.args, intent: frame.intent });
        } else if (frame.args) call.args = frame.args;
        return;
      }
      case "tool_execution_update": {
        const call = this.calls.get(frame.toolCallId!);
        if (call?.state !== "called") return;
        call.partial = frame.partialResult;
        this.progress(call);
        return;
      }
      case "tool_execution_end":
        this.settleTool(frame.toolCallId!, frame.result, frame.isError === true);
        return;
      case "auto_retry_start":
        if (!this.step) return;
        this.store.publish("session.retry.scheduled", {
          sessionID: this.sessionID,
          assistantMessageID: this.step.id,
          attempt: frame.attempt ?? 1,
          at: Date.now() + (frame.delayMs ?? 0),
          error: { type: "provider", message: frame.errorMessage ?? "Request failed" },
        });
        return;
      case "auto_compaction_start":
        this.compactionStarted("auto");
        return;
      case "manual_compaction_start":
        this.compactionStarted("manual");
        return;
      case "auto_compaction_end":
      case "manual_compaction_end":
        if (frame.errorMessage || frame.aborted || frame.skipped) {
          this.compactionFailed(frame.errorMessage ?? (frame.aborted ? "Compaction aborted" : "Compaction skipped"));
        } else this.compactionEnded(frame.result?.summary ?? "");
        return;
    }
  }

  /** A running command's card, from `omp-shell.ts`. False when the call isn't this chat's. */
  shellView(id: string, view: ShellView): boolean {
    const call = this.calls.get(id);
    if (call?.state !== "called") return false;
    call.view = view;
    this.progress(call);
    return true;
  }

  private progress(call: Call): void {
    this.store.publish("session.tool.progress", {
      sessionID: this.sessionID,
      assistantMessageID: call.messageID,
      id: call.id,
      metadata: { ...toolMetadata(call.ompName, call.args, call.partial, true), ...(call.view && { view: call.view }) },
    });
  }

  private model(message: OmpMessage | undefined): ModelRef {
    const id = message?.model ?? this.record.model?.id ?? "";
    const providerID = message?.provider ?? this.record.model?.providerID ?? "";
    const variant = this.record.model?.id === id ? this.record.model.variant : undefined;
    return { id, providerID, variant };
  }

  private beginStep(message: OmpMessage | undefined): Step {
    this.startExecution();
    if (this.step && !this.step.done) this.endStep(this.step);
    const step: Step = {
      id: ascendingId("msg"),
      counts: { text: 0, reasoning: 0 },
      blocks: new Map(),
      firstToken: false,
      done: false,
      message,
    };
    this.step = step;
    this.store.publish("session.step.started", {
      sessionID: this.sessionID,
      assistantMessageID: step.id,
      agent: this.record.agent ?? "build",
      model: this.model(message),
      started: this.store.tick(this.record),
    });
    return step;
  }

  private firstToken(step: Step): void {
    if (step.firstToken) return;
    step.firstToken = true;
    this.store.publish("session.step.first-token", { sessionID: this.sessionID, assistantMessageID: step.id });
  }

  private openBlock(step: Step, index: number, kind: BlockKind): Block {
    const block: Block = { kind, ordinal: step.counts[kind]++, text: "", open: true };
    step.blocks.set(index, block);
    // A model that thinks in silence sends nothing until it is done, so its thought began when it
    // was asked: timed from the first word, every thought would take no time at all.
    const asked = kind === "reasoning" && LUMPED_THINKING.test(this.record.model?.id ?? "") ? this.askedAt : undefined;
    this.askedAt = undefined;
    this.store.publish(
      `session.${kind}.started`,
      { sessionID: this.sessionID, assistantMessageID: step.id, ordinal: block.ordinal },
      asked,
    );
    return block;
  }

  private closeBlock(step: Step, block: Block, text = block.text): void {
    if (!block.open) return;
    block.open = false;
    this.store.publish(`session.${block.kind}.ended`, {
      sessionID: this.sessionID,
      assistantMessageID: step.id,
      ordinal: block.ordinal,
      text,
    });
  }

  private stream(event: OmpStreamEvent): void {
    const step = this.step ?? this.beginStep(event.partial);
    const index = event.contentIndex ?? 0;
    const started = event.partial?.content?.[index] as OmpBlock | undefined;
    switch (event.type) {
      case "text_start":
        this.firstToken(step);
        this.openBlock(step, index, "text");
        return;
      case "thinking_start":
        this.firstToken(step);
        this.openBlock(step, index, started?.narration ? "text" : "reasoning");
        return;
      case "text_delta":
      case "thinking_delta": {
        const block =
          step.blocks.get(index) ?? this.openBlock(step, index, event.type === "text_delta" ? "text" : "reasoning");
        this.firstToken(step);
        // Such a summary comes in pieces a second apart. Kept back until it is whole, the app can type
        // it out from the start instead of flashing it.
        if (block.kind === "reasoning" && LUMPED_THINKING.test(this.record.model?.id ?? "")) block.held = true;
        block.text += event.delta ?? "";
        if (block.held) return;
        this.store.publish(`session.${block.kind}.delta`, {
          sessionID: this.sessionID,
          assistantMessageID: step.id,
          ordinal: block.ordinal,
          delta: event.delta ?? "",
        });
        return;
      }
      case "text_end":
      case "thinking_end": {
        let block = step.blocks.get(index);
        if (!block) return;
        // omp learns that a thought is narration, the reply itself, only from the signature that
        // ends it. The thought is left blank, which the app doesn't draw, and the words become text.
        if (block.kind === "reasoning" && started?.narration) {
          this.closeBlock(step, block, "");
          block = this.openBlock(step, index, "text");
        }
        this.closeBlock(step, block, event.content);
        return;
      }
      case "toolcall_start":
      case "toolcall_delta":
        this.firstToken(step);
        // The card's name can depend on its arguments, so some calls wait for them.
        if (started?.id && started.name && nameSettled(started.name, started.arguments)) this.announce(started);
        return;
      case "toolcall_end":
        this.firstToken(step);
        if (event.toolCall) this.call(event.toolCall);
        return;
    }
  }

  private announce(block: OmpBlock): Call | undefined {
    const step = this.step;
    if (!step || !block.id || !block.name) return undefined;
    const existing = this.calls.get(block.id);
    if (existing) return existing;
    const call: Call = {
      id: block.id,
      messageID: step.id,
      ompName: block.name,
      args: block.arguments ?? {},
      intent: block.intent,
      state: "announced",
    };
    this.calls.set(call.id, call);
    this.store.publish("session.tool.input.started", {
      sessionID: this.sessionID,
      assistantMessageID: step.id,
      id: call.id,
      name: describeTool(call.ompName, call.args, { cwd: this.record.directory, intent: call.intent }).name,
    });
    return call;
  }

  /** The complete call has arrived. */
  private call(block: OmpBlock): void {
    const call = this.announce(block);
    if (call?.state !== "announced") return;
    call.args = block.arguments ?? call.args;
    call.intent = block.intent ?? call.intent;
    // A todo's summary comes from its result, so its input is published with that.
    if (call.ompName !== "todo") this.publishCalled(call);
  }

  private publishCalled(call: Call, details?: unknown): void {
    call.state = "called";
    const { input } = describeTool(call.ompName, call.args, {
      cwd: this.record.directory,
      intent: call.intent,
      details,
    });
    if (call.ompName === "wait") {
      // A wait on nothing but subagents reads as idle in the app; a command, listed or only just
      // moved to the background (omp's job list comes once a second), keeps the status line.
      const jobs = this.record.jobs ?? [];
      const running = jobs.filter((job) => job.status === "running");
      const onCommand =
        running.some((job) => job.type !== "task") ||
        [...(this.record.shells ?? [])].some(([id, shell]) => !shell.foreground && !jobs.some((job) => job.id === id));
      const agents = new Set(running.filter((job) => job.type === "task").map((job) => job.id));
      for (const { open } of this.spawned.values()) {
        for (const [job, done] of open) if (!done) agents.add(job);
      }
      if (!onCommand && agents.size) input.description = agents.size === 1 ? "subagent" : "subagents";
    }
    const ref = { sessionID: this.sessionID, assistantMessageID: call.messageID, id: call.id };
    this.store.publish("session.tool.input.ended", { ...ref, text: JSON.stringify(input) });
    this.store.publish("session.tool.called", { ...ref, input, executed: false });
  }

  private settleTool(id: string, result: OmpToolResult | undefined, isError: boolean): void {
    const call = this.calls.get(id);
    if (!call || call.state === "done") return;
    if (call.state === "announced") this.publishCalled(call, result?.details);
    call.state = "done";
    const ref = { sessionID: this.sessionID, assistantMessageID: call.messageID, id, executed: false as const };
    const content = toolContent(result);
    // Files a command changed show as their own cards, with their diffs, after it.
    shellCards(call.ompName, result?.details, Date.now()).forEach(({ name, input, metadata: meta }, index) => {
      const card = { sessionID: this.sessionID, assistantMessageID: call.messageID, id: `${id}-file-${index}` };
      this.store.publish("session.tool.input.started", { ...card, name });
      this.store.publish("session.tool.input.ended", { ...card, text: JSON.stringify(input) });
      this.store.publish("session.tool.called", { ...card, input, executed: false });
      this.store.publish("session.tool.success", { ...card, executed: false, content: [], metadata: meta });
    });
    const jobs = !isError && call.ompName === "task" ? asyncJobs(result) : undefined;
    const metadata = jobs ? { status: "running" } : toolMetadata(call.ompName, call.args, result, false);
    if (!isError) {
      this.store.publish("session.tool.success", { ...ref, content, metadata });
      if (jobs) {
        this.spawned.set(id, { messageID: call.messageID, content, open: new Map(jobs.map((job) => [job, false])) });
        // The list may already show them over, and won't be sent again unless it changes.
        this.trackJobs(this.record.jobs ?? []);
      }
      return;
    }
    this.store.publish("session.tool.failed", {
      ...ref,
      error: this.interruptRequested
        ? { type: "aborted", message: "Tool execution interrupted" }
        : { type: "tool.execution", message: textOf(result?.content) || "Tool failed" },
      content,
      metadata,
    });
  }

  /** omp's job list changed: a subagent call ends once all its jobs have. */
  trackJobs(jobs: readonly Job[]): void {
    if (!this.spawned.size) return;
    const statuses = new Map(jobs.map((job) => [job.id, job.status]));
    for (const [id, call] of this.spawned) {
      for (const [job, seen] of call.open) {
        const status = statuses.get(job);
        if (status === "failed") call.failure = "failed";
        else if (status === "cancelled") call.failure ??= "cancelled";
        // A finished job eventually drops off the list.
        if (status === "completed" || status === "failed" || status === "cancelled" || (status === undefined && seen)) {
          call.open.delete(job);
        } else if (status !== undefined) call.open.set(job, true);
      }
      if (!call.open.size) this.endSpawned(id, call);
    }
  }

  /** omp is gone, and its subagents with it. */
  stopSpawned(): void {
    for (const [id, call] of this.spawned) this.endSpawned(id, { ...call, failure: "cancelled" });
  }

  private endSpawned(id: string, call: Spawned): void {
    this.spawned.delete(id);
    // `name`, because the app forgot it when the call first returned.
    const ref = { sessionID: this.sessionID, assistantMessageID: call.messageID, id, name: "subagent", executed: false as const };
    const { content } = call;
    if (!call.failure) {
      this.store.publish("session.tool.success", { ...ref, content, metadata: { status: "completed" } });
      return;
    }
    this.store.publish("session.tool.failed", {
      ...ref,
      // The app reads this wording as "Stopped" rather than "Failed".
      error:
        call.failure === "cancelled"
          ? { type: "aborted", message: "Tool execution interrupted" }
          : { type: "tool.execution", message: "A subagent failed" },
      content,
      metadata: { status: "completed" },
    });
  }

  private endMessage(message: OmpMessage): void {
    const step = this.step && !this.step.done ? this.step : this.beginStep(message);
    step.message = message;
    // Anything that arrived without streaming events.
    const content = Array.isArray(message.content) ? message.content : [];
    content.forEach((block, index) => {
      if (block.type === "toolCall") this.call(block);
      else if (step.blocks.has(index)) return;
      else if ((block.type === "text" && block.text) || (block.type === "thinking" && block.thinking)) {
        const kind = block.type === "thinking" && !block.narration ? "reasoning" : "text";
        const opened = this.openBlock(step, index, kind);
        opened.text = (block.type === "text" ? block.text : block.thinking)!;
        this.firstToken(step);
      }
    });
    for (const block of step.blocks.values()) this.closeBlock(step, block);
    this.store.publish("session.step.streamed", { sessionID: this.sessionID, assistantMessageID: step.id });
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      const aborted = message.stopReason === "aborted";
      const error = {
        type: aborted ? "aborted" : "unknown",
        message: message.errorMessage || (aborted ? "Step interrupted" : "Request failed"),
      };
      if (!aborted) this.lastError = error;
      this.failStep(step, error);
    } else this.lastError = undefined;
  }

  private failStep(step: Step, error: SessionError): void {
    for (const call of this.calls.values()) {
      if (call.messageID !== step.id || call.state === "done") continue;
      call.state = "done";
      this.store.publish("session.tool.failed", {
        sessionID: this.sessionID,
        assistantMessageID: step.id,
        id: call.id,
        executed: false,
        error: { type: "aborted", message: "Tool execution interrupted" },
      });
    }
    for (const block of step.blocks.values()) this.closeBlock(step, block);
    step.done = true;
    const usage = step.message?.usage;
    this.store.publish("session.step.failed", {
      sessionID: this.sessionID,
      assistantMessageID: step.id,
      error,
      ...(measured(usage) && { cost: usage!.cost?.total ?? 0, tokens: toTokens(usage) }),
    });
  }

  private endStep(step: Step, message = step.message): void {
    step.done = true;
    this.store.publish("session.step.ended", {
      sessionID: this.sessionID,
      assistantMessageID: step.id,
      finish: toFinish(message?.stopReason),
      cost: message?.usage?.cost?.total ?? 0,
      tokens: toTokens(message?.usage),
    });
    this.store.publish("session.usage.updated", { sessionID: this.sessionID, ...this.store.totals(this.record) });
  }

  /** The run is over. */
  finish(): void {
    if (!this.record.running) return;
    const step = this.step;
    if (step && !step.done) {
      if (this.interruptRequested) this.failStep(step, { type: "aborted", message: "Step interrupted" });
      else this.endStep(step);
    }
    const sessionID = this.sessionID;
    this.reportChanges();
    if (this.interruptRequested) {
      this.store.publish("session.execution.interrupted", { sessionID, reason: "user" });
    } else if (this.lastError) {
      this.store.publish("session.execution.failed", { sessionID, error: this.lastError });
    } else this.store.publish("session.execution.succeeded", { sessionID });
    this.reset();
    this.onIdle();
  }

  /** The run cannot continue: omp died or refused the prompt. */
  fail(message: string): void {
    if (!this.record.running) return;
    const error = { type: "unknown", message };
    if (this.step && !this.step.done) this.failStep(this.step, error);
    this.reportChanges();
    this.store.publish("session.execution.failed", { sessionID: this.sessionID, error });
    this.reset();
  }

  /** We are stopping omp mid-run. */
  shutdown(): void {
    if (!this.record.running) return;
    if (this.step && !this.step.done) this.failStep(this.step, { type: "aborted", message: "Step interrupted" });
    this.store.publish("session.execution.interrupted", { sessionID: this.sessionID, reason: "shutdown" });
    this.reset();
  }

  /** The app's "Changed files" card stands on the run's last step naming them. */
  private reportChanges(): void {
    const changes = runChanges(this.store, this.record);
    if (!changes.length) return;
    this.store.unreview(this.sessionID, changes.map(changeKey));
    const files = [...new Set(changes.map((change) => change.file))];
    const last = this.store.visible(this.record).findLast((message) => message.type === "assistant");
    if (last?.type !== "assistant") return;
    const { id, finish, cost, tokens } = last;
    this.store.publish("session.step.ended", { sessionID: this.sessionID, assistantMessageID: id, finish, cost, tokens, files });
  }

  private reset(): void {
    this.step = undefined;
    this.lastError = undefined;
    this.interruptRequested = false;
    this.holdRun = false;
    this.calls.clear();
  }

  compactionStarted(reason: "auto" | "manual", inputID?: string): void {
    if (this.compacting) return;
    this.compacting = reason;
    this.store.publish("session.compaction.started", { sessionID: this.sessionID, reason, inputID });
  }

  compactionEnded(text: string): void {
    const reason = this.compacting;
    if (!reason) return;
    this.compacting = undefined;
    const context = this.compactionContext;
    this.compactionContext = undefined;
    this.store.publish("session.compaction.ended", { sessionID: this.sessionID, reason, text, context });
  }

  compactionFailed(message: string): void {
    const reason = this.compacting;
    if (!reason) return;
    this.compacting = undefined;
    this.compactionContext = undefined;
    this.store.publish("session.compaction.failed", {
      sessionID: this.sessionID,
      reason,
      error: { type: "unknown", message },
    });
  }

  /** A plan up for approval, shown as a file rather than pasted into the chat. */
  planCard(name: string): void {
    const step = this.step;
    const own = step && !step.done ? undefined : this.beginStep(undefined);
    const ref = { sessionID: this.sessionID, assistantMessageID: (own ?? step!).id, id: ascendingId("msg") };
    const input = { name };
    this.store.publish("session.tool.input.started", { ...ref, name: "plan" });
    this.store.publish("session.tool.input.ended", { ...ref, text: JSON.stringify(input) });
    this.store.publish("session.tool.called", { ...ref, input, executed: false });
    this.store.publish("session.tool.success", { ...ref, executed: false, content: [], metadata: {} });
    if (!own) return;
    this.firstToken(own);
    this.store.publish("session.step.streamed", { sessionID: this.sessionID, assistantMessageID: own.id });
    this.endStep(own, { role: "assistant", stopReason: "stop" });
  }

  /** Text omp produced outside the model stream, such as local command output. */
  appendText(text: string): void {
    const step = this.step;
    if (step && !step.done) {
      const block = this.openBlock(step, -1 - step.counts.text, "text");
      this.firstToken(step);
      this.closeBlock(step, block, text);
      return;
    }
    const own = this.beginStep(undefined);
    this.firstToken(own);
    this.closeBlock(own, this.openBlock(own, 0, "text"), text);
    this.store.publish("session.step.streamed", { sessionID: this.sessionID, assistantMessageID: own.id });
    this.endStep(own, { role: "assistant", stopReason: "stop" });
  }

  /** The assistant message holding a tool call. */
  messageOf(callID: string): string | undefined {
    return this.calls.get(callID)?.messageID;
  }

  /** The unfinished call of an omp tool, for dialogs that do not name theirs. */
  openCall(ompName: string): { messageID: string; id: string } | undefined {
    for (const call of this.calls.values()) {
      if (call.ompName === ompName && call.state !== "done") return { messageID: call.messageID, id: call.id };
    }
    return undefined;
  }
}
