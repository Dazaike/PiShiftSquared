/**
 * A subagent's chat. It has no omp of its own: everything goes through its root session's omp,
 * which revives the agent if it was parked.
 */

import type { LiveContext, LiveSession, Subagent } from "./live";
import { enqueue, errorText, markSteered, outgoing, rejectPrompt, runEnd, type Outgoing, type PromptInput } from "./pending";
import type { SessionRecord } from "./store";
import type { AgentCommand, FormAnswer, InboxItem, ModelRef } from "./wire";

export class ChildSession {
  /** What omp is sent for each admitted prompt, by inbox ID; also answers a retried request. */
  private readonly accepted = new Map<string, Outgoing>();
  /** Prompts reach the agent one at a time, in the order they were sent. */
  private submitting: Promise<void> = Promise.resolve();

  constructor(
    private readonly context: LiveContext,
    readonly record: SessionRecord,
    /** Looked up each time: deleting or restarting the root replaces it. */
    private readonly root: () => LiveSession,
  ) {}

  private get agent(): Subagent {
    return this.root().adopt(this.record.agentName!);
  }

  private ask(command: Omit<AgentCommand, "request" | "name">): Promise<void> {
    return this.root().ask({ name: this.record.agentName!, ...command });
  }

  prompt(input: PromptInput): InboxItem {
    const known = input.id ? this.accepted.get(input.id) : undefined;
    if (known) return known.item;
    const { store } = this.context;
    store.load(this.record);
    const next = outgoing(this.record.id, input);
    // What a stop left in the tray goes first.
    this.resend();
    this.accepted.set(next.item.id, next);
    enqueue(store, next.item);
    this.send(next.item.id);
    return next.item;
  }

  /** Pending messages the agent doesn't have: held by a stop, or lost with its omp. */
  private resend(): void {
    const { inFlight } = this.agent;
    for (const item of this.record.inbox) if (!inFlight.has(item.id) && this.accepted.has(item.id)) this.send(item.id);
  }

  private send(inboxID: string): void {
    this.agent.inFlight.add(inboxID);
    this.submitting = this.submitting
      .then(async () => {
        const next = this.accepted.get(inboxID);
        // Cancelled or stopped while it waited.
        if (!next || !this.agent.inFlight.has(inboxID) || !this.record.inbox.some((item) => item.id === inboxID)) return;
        try {
          await this.ask({ action: "send", text: next.message, images: next.images.length ? next.images : undefined });
        } catch (error) {
          const { inFlight, translator } = this.agent;
          inFlight.delete(inboxID);
          rejectPrompt(this.context.store, this.record, translator, inboxID, errorText(error));
        }
      })
      .catch((error) => console.warn(errorText(error)));
  }

  /** Take a queued message back from the agent; false when it has already read it. */
  private async withdraw(inboxID: string): Promise<boolean> {
    try {
      await this.ask({ action: "remove", text: this.accepted.get(inboxID)?.message });
      return true;
    } catch (error) {
      console.warn(errorText(error));
      return false;
    }
  }

  async interrupt(): Promise<boolean> {
    const { inFlight, translator } = this.agent;
    if (!this.record.running && !this.record.inbox.some((item) => inFlight.has(item.id))) return false;
    // Queued messages stay in the tray; an abort would otherwise run them at once.
    for (const item of this.record.inbox) if (inFlight.delete(item.id)) await this.withdraw(item.id);
    translator.interruptRequested = true;
    await this.ask({ action: "interrupt" });
    return true;
  }

  async steerInbox(inboxID: string): Promise<void> {
    if (!markSteered(this.context.store, this.record, inboxID)) return;
    const { inFlight, translator } = this.agent;
    if (!inFlight.has(inboxID)) return this.resend();
    translator.interruptRequested = true;
    await this.ask({ action: "deliver" });
  }

  async cancelInbox(inboxID: string): Promise<void> {
    if (!this.record.inbox.some((item) => item.id === inboxID)) return;
    if (this.agent.inFlight.has(inboxID) && !(await this.withdraw(inboxID))) return;
    this.agent.inFlight.delete(inboxID);
    this.context.store.publish("session.inbox.cancelled", { sessionID: this.record.id, inboxID });
  }

  async setModel(model: ModelRef): Promise<void> {
    this.context.store.load(this.record);
    const previous = this.record.model;
    if (previous?.id === model.id && previous.providerID === model.providerID && previous.variant === model.variant) return;
    // Recorded first, so the roster omp sends with its answer isn't taken for a second change.
    this.record.model = model;
    try {
      await this.ask({ action: "model", provider: model.providerID, modelId: model.id, thinking: model.variant });
    } catch (error) {
      this.record.model = previous;
      throw error;
    }
    this.context.store.publish("session.model.selected", { sessionID: this.record.id, model, previous });
  }

  /** A subagent has no plan mode. */
  async setAgent(): Promise<void> {}

  async waitIdle(): Promise<void> {
    if (this.record.running) await runEnd(this.context.store, this.record);
  }

  cancelJob(id: string): Promise<void> {
    return this.root().cancelJob(id);
  }

  /** A subagent's dialogs are raised on its root session. */
  replyPermission(_id: string, _decision: "once" | "always" | "reject"): boolean {
    return false;
  }

  replyForm(_id: string, _answer: FormAnswer): boolean {
    return false;
  }

  cancelForm(_id: string): boolean {
    return false;
  }
}
