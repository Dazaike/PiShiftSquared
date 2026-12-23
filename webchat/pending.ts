/** A prompt on its way to omp: what the tray shows, what omp is sent, and how it ends badly. */

import { ascendingId } from "./ids";
import type { SessionRecord, Store } from "./store";
import type { Translator } from "./translate";
import type { Delivery, FileAttachment, InboxItem, UserPayload } from "./wire";

export interface PromptFile {
  uri: string;
  name?: string;
  mime?: string;
  mention?: unknown;
  description?: string;
}

export interface PromptInput {
  id?: string;
  text: string;
  /** What omp receives when it differs from what is shown, e.g. a slash command. */
  message?: string;
  files?: PromptFile[];
  agents?: unknown[];
  skills?: unknown[];
  metadata?: Record<string, unknown>;
  delivery?: Delivery;
}

export interface OmpImage {
  type: "image";
  mimeType: string;
  data: string;
}

export interface Outgoing {
  item: InboxItem;
  /** The text omp receives, which its queue commands match on. */
  message: string;
  images: OmpImage[];
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** UI attachments as omp images, shown attachments, and text omp can only read inline. */
function convertFiles(files: PromptFile[]): { images: OmpImage[]; shown: FileAttachment[]; inline: string } {
  const images: OmpImage[] = [];
  const shown: FileAttachment[] = [];
  let inline = "";
  for (const file of files) {
    // `file:` mentions are already in the text as @path.
    const match = /^data:([^;,]*)([^,]*),(.*)$/s.exec(file.uri);
    if (!match) continue;
    const [, type, parameters, body] = match;
    const mime = type || file.mime || "text/plain";
    const data = parameters!.includes(";base64") ? body! : Buffer.from(decodeURIComponent(body!)).toString("base64");
    shown.push({
      data,
      mime,
      source: { type: "inline" },
      name: file.name,
      description: file.description,
      mention: file.mention,
    });
    const name = file.name ?? "attachment";
    if (mime.startsWith("image/")) images.push({ type: "image", mimeType: mime, data });
    else if (mime.startsWith("text/") || mime === "application/json") {
      inline += `\n\n<file name="${name}">\n${Buffer.from(data, "base64").toString("utf8")}\n</file>`;
    } else inline += `\n\n[Attachment ${name} (${mime}) cannot be read]`;
  }
  return { images, shown, inline };
}

export function outgoing(sessionID: string, input: PromptInput): Outgoing {
  const { images, shown, inline } = convertFiles(input.files ?? []);
  const payload: UserPayload = {
    text: input.text,
    files: shown.length ? shown : undefined,
    agents: input.agents,
    skills: input.skills,
    metadata: input.metadata,
  };
  return {
    item: {
      id: input.id ?? ascendingId("msg"),
      sessionID,
      time: { created: Date.now() },
      type: "user",
      payload,
      delivery: input.delivery ?? "steer",
    },
    message: (input.message ?? input.text) + inline,
    images,
  };
}

export function enqueue(store: Store, { sessionID, id, payload, delivery }: InboxItem): void {
  store.publish("session.inbox.enqueued", { sessionID, inboxID: id, item: { type: "user", payload, delivery } });
}

/** A prompt omp would not take. */
export function rejectPrompt(store: Store, record: SessionRecord, translator: Translator, inboxID: string, message: string): void {
  if (record.running) {
    store.publish("session.inbox.cancelled", { sessionID: record.id, inboxID });
    translator.appendText(`Not sent: ${message}`);
    return;
  }
  translator.startExecution();
  translator.deliver(inboxID, null);
  translator.fail(message);
}

/**
 * Mark `inboxID` to be read now. omp holds one queue, so what was queued before it goes with it.
 * False when it is no longer pending.
 */
export function markSteered(store: Store, record: SessionRecord, inboxID: string): boolean {
  const at = record.inbox.findIndex((item) => item.id === inboxID);
  if (at < 0) return false;
  for (const item of record.inbox.slice(0, at + 1)) {
    if (item.delivery === "queue") {
      store.publish("session.inbox.delivery.changed", { sessionID: record.id, inboxID: item.id, delivery: "steer" });
    }
  }
  return true;
}

/** Resolves when the session's run ends. */
export async function runEnd(store: Store, record: SessionRecord): Promise<void> {
  const done = Promise.withResolvers<void>();
  const unsubscribe = store.subscribe((event) => {
    if (
      event.type === "session.execution.succeeded" ||
      event.type === "session.execution.failed" ||
      event.type === "session.execution.interrupted"
    ) {
      if (event.data.sessionID === record.id) done.resolve();
    }
  });
  await done.promise;
  unsubscribe();
}
