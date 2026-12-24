/**
 * omp session JSONL -> OpenCode messages. Parsed raw: `buildTranscriptRows` merges
 * consecutive tool-only assistant messages, which would lose OpenCode's step boundaries.
 */

import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import { readTranscriptBlob } from "../src/main/transcript";
import { entryMessageId } from "./ids";
import { stagedRevert } from "./revert";
import { describeTool, shellCards, toolContent, toolMetadata } from "./tools";
import {
  measured,
  SILENT_ABORT,
  textOf,
  toFinish,
  toTokens,
  type AssistantPart,
  type FileAttachment,
  type Message,
  type ModelRef,
  type OmpBlock,
  type OmpMessage,
  type TodoPhase,
  type ToolState,
} from "./wire";

interface Entry {
  type?: string;
  id?: string;
  parentId?: string | null;
  timestamp?: string;
  message?: OmpMessage;
  content?: string | OmpBlock[];
  display?: boolean;
  summary?: string;
  tokensBefore?: number;
  tokensAfter?: number;
  thinkingLevel?: string;
  cwd?: string;
  title?: string;
  customType?: string;
  data?: { phases?: TodoPhase[] };
  /** An `async-result` entry: the background jobs it reports. */
  details?: {
    jobs?: { jobId: string; status?: string; exitCode?: number }[];
    /** A `skill-prompt` entry: the skill and what was typed with it. */
    name?: string;
    args?: string;
    prompt?: string;
  };
  attribution?: string;
  /** A late usage record: the leaf the session was on when it was written. */
  activeLeafId?: string | null;
}

export interface History {
  messages: Message[];
  /** Model of the last assistant turn, with the thinking level in force. */
  model?: ModelRef;
  /** The message an undo in force goes back to: it and what follows are undone, not gone. */
  revert?: string;
}

const HEADER_BYTES = 65536;
/** The shell command omp's plan mode submits a plan with. */
const PROPOSE = /^\s*propose\s+([A-Za-z0-9_-]+)\s*$/;

function parseEntry(line: string): Entry | null {
  if (!line.trim()) return null;
  try {
    return JSON.parse(line) as Entry;
  } catch {
    // A half-written last line while omp appends.
    return null;
  }
}

export function readSessionHeader(path: string): { id?: string; cwd?: string; title?: string } {
  const buffer = Buffer.alloc(HEADER_BYTES);
  let text = "";
  try {
    const fd = openSync(path, "r");
    try {
      text = buffer.toString("utf8", 0, readSync(fd, buffer, 0, HEADER_BYTES, 0));
    } finally {
      closeSync(fd);
    }
  } catch {
    return {};
  }
  let title: string | undefined;
  for (const line of text.split("\n")) {
    const entry = parseEntry(line);
    if (entry?.type === "title" && entry.title) title = entry.title;
    if (entry?.type === "session") return { id: entry.id, cwd: entry.cwd, title: title ?? entry.title };
  }
  return {};
}

/** `child`: a subagent's transcript, whose prompts come from its parent. */
export function readHistory(path: string, cwd: string, child = false): History {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return { messages: [] };
  }
  return parseHistory(text, cwd, child);
}

/**
 * A branch: `parentId` walked from `from`, or else from where the session is, minus everything
 * before a context reset.
 */
function activeChain(text: string, from?: string): Entry[] {
  const byId = new Map<string, Entry>();
  let last: Entry | undefined;
  for (const line of text.split("\n")) {
    const entry = parseEntry(line);
    if (!entry?.id || entry.type === "title" || entry.type === "session") continue;
    byId.set(entry.id, entry);
    last = entry;
  }
  const leaf = from ?? (last?.activeLeafId !== undefined ? last.activeLeafId : last?.id);
  const chain: Entry[] = [];
  const seen = new Set<string>();
  for (let entry = byId.get(leaf ?? ""); entry && !seen.has(entry.id!); entry = byId.get(entry.parentId ?? "")) {
    seen.add(entry.id!);
    if (entry.type === "reset_boundary") break;
    chain.push(entry);
  }
  return chain.reverse();
}

/**
 * The to-do list a transcript's active branch ends with: the last `todo` result that changed it, or the
 * last edit made outside that tool (`/todo`, eval's `tool.todo`).
 */
export function parseTodos(text: string): TodoPhase[] {
  for (const entry of activeChain(text).reverse()) {
    if (entry.type === "custom" && entry.customType === "user_todo_edit" && entry.data?.phases) return entry.data.phases;
    const message = entry.message;
    if (message?.role !== "toolResult" || message.toolName !== "todo" || message.isError) continue;
    const details = message.details as { op?: string; phases?: TodoPhase[] } | undefined;
    if (details?.phases && details.op !== "view") return details.phases;
  }
  return [];
}

export function readTodos(path: string): TodoPhase[] {
  try {
    return parseTodos(readFileSync(path, "utf8"));
  } catch {
    return [];
  }
}

function userFiles(content: OmpMessage["content"]): FileAttachment[] {
  if (!Array.isArray(content)) return [];
  const files: FileAttachment[] = [];
  for (const block of content) {
    if (block.type !== "image" || !block.data) continue;
    const mime = block.mimeType ?? "image/png";
    const data = block.data.startsWith("blob:")
      ? readTranscriptBlob(block.data, mime)?.replace(/^data:[^,]*,/, "")
      : block.data;
    if (data) files.push({ data, mime, source: { type: "inline" } });
  }
  return files;
}

export function parseHistory(text: string, cwd: string, child = false): History {
  let chain = activeChain(text);
  // An undone chat reads back whole, with where the undo starts.
  const staged = stagedRevert(chain);
  if (staged) chain = activeChain(text, staged.leaf);
  let revert: string | undefined;
  const results = new Map<string, OmpMessage>();
  for (const entry of chain) {
    const message = entry.message;
    if (message?.role === "toolResult" && message.toolCallId) results.set(message.toolCallId, message);
  }

  const messages: Message[] = [];
  let model: ModelRef | undefined;
  let thinkingLevel: string | undefined;
  let at = 0;
  /** Metadata of the calls that moved to the background, by job ID, until their result arrives. */
  const background = new Map<string, Record<string, unknown>>();

  for (const entry of chain) {
    // The UI orders by (time, ID) and IDs of same-millisecond entries are random, so keep times distinct.
    at = Math.max(Date.parse(entry.timestamp ?? "") || 0, at + 1);
    const id = entryMessageId(at, entry.id!);
    if (entry.id === staged?.entry) revert = id;
    const time = { created: at };
    if (entry.type === "thinking_level_change") {
      thinkingLevel = entry.thinkingLevel;
      continue;
    }
    if (entry.type === "compaction") {
      const { tokensBefore: before, tokensAfter: after } = entry;
      messages.push({
        id,
        type: "compaction",
        time,
        status: "completed",
        reason: "auto",
        summary: entry.summary ?? "",
        ...(typeof before === "number" && typeof after === "number" && { context: { before, after } }),
      });
      continue;
    }
    if (entry.type === "custom_message") {
      // Shown as what was typed, not as the skill's whole text that omp sends the model.
      if (entry.customType === "skill-prompt" && entry.attribution === "user") {
        const { name, args, prompt } = entry.details ?? {};
        const files = userFiles(entry.content);
        const text = prompt ?? `/skill:${name}${args ? ` ${args}` : ""}`;
        messages.push({ id, type: "user", time, text, ...(files.length && { files }) });
        continue;
      }
      if (entry.customType === "async-result") {
        for (const job of entry.details?.jobs ?? []) {
          const metadata = background.get(job.jobId);
          if (!metadata) continue;
          background.delete(job.jobId);
          if (job.exitCode !== undefined) metadata.exit = job.exitCode;
        }
      }
      if (entry.display) messages.push({ id, type: "synthetic", time, text: textOf(entry.content) });
      continue;
    }
    const message = entry.message;
    if (entry.type !== "message" || !message) continue;

    if (message.role === "user") {
      if (message.synthetic || (message.attribution === "agent" && !child)) continue;
      const files = userFiles(message.content);
      messages.push({ id, type: "user", time, text: textOf(message.content), ...(files.length && { files }) });
      continue;
    }
    if (message.role === "custom" && message.display) {
      messages.push({ id, type: "synthetic", time, text: textOf(message.content) });
      continue;
    }
    if (message.role === "bashExecution") {
      const output = message.output ?? "";
      const size = Buffer.byteLength(output);
      messages.push({
        id,
        type: "shell",
        time: { created: at, completed: at },
        shellID: id,
        command: message.command ?? "",
        status: message.cancelled ? "killed" : "exited",
        exit: message.exitCode,
        output: { output, cursor: size, size, truncated: message.truncated ?? false },
      });
      continue;
    }
    if (message.role !== "assistant") continue;
    const silent = message.errorMessage === SILENT_ABORT;
    if (silent && !message.content?.length) continue;

    const content: AssistantPart[] = [];
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block.type === "text" && block.text) content.push({ type: "text", text: block.text });
      else if (block.type === "thinking" && block.thinking) {
        content.push({ type: block.narration ? "text" : "reasoning", text: block.thinking });
      } else if (block.type === "toolCall" && block.id && block.name) {
        const result = results.get(block.id);
        const output = result && {
          content: Array.isArray(result.content) ? result.content : [],
          details: result.details,
        };
        const view = describeTool(block.name, block.arguments, {
          cwd,
          intent: block.intent,
          details: result?.details,
        });
        const metadata = toolMetadata(block.name, block.arguments, output, false);
        if (typeof metadata.job === "string") background.set(metadata.job, metadata);
        let state: ToolState;
        if (!result) {
          state = {
            status: "error",
            input: view.input,
            error: { type: "aborted", message: "Tool execution interrupted" },
          };
        } else if (result.isError) {
          state = {
            status: "error",
            input: view.input,
            error: { type: "tool.execution", message: textOf(result.content) || "Tool failed" },
            content: toolContent(output),
            metadata,
          };
        } else state = { status: "completed", input: view.input, content: toolContent(output), metadata };
        content.push({
          type: "tool",
          id: block.id,
          name: view.name,
          time: { created: at, ran: at, completed: result?.timestamp ?? at },
          state,
        });
        shellCards(block.name, result?.details, result?.timestamp ?? at).forEach(({ name, input, metadata }, index) => {
          content.push({
            type: "tool",
            id: `${block.id}-file-${index}`,
            name,
            time: { created: at, ran: at, completed: result?.timestamp ?? at },
            state: { status: "completed", input, content: [], metadata },
          });
        });
        // A proposed plan shows as its file, as it did when it was up for approval.
        const slug = block.name === "bash" && PROPOSE.exec(String(block.arguments?.command ?? ""))?.[1];
        if (slug) {
          content.push({
            type: "tool",
            id: `${block.id}-plan`,
            name: "plan",
            time: { created: at, ran: at, completed: at },
            state: { status: "completed", input: { name: `${slug}-plan.md` }, content: [], metadata: {} },
          });
        }
      }
    }

    model = { id: message.model ?? "", providerID: message.provider ?? "" };
    const stop = silent ? "stop" : message.stopReason;
    messages.push({
      id,
      type: "assistant",
      agent: "build",
      model,
      content,
      time: { created: at, completed: at },
      finish: toFinish(stop),
      ...(measured(message.usage) && { cost: message.usage!.cost?.total ?? 0, tokens: toTokens(message.usage) }),
      ...((stop === "error" || stop === "aborted") && {
        error: {
          type: stop === "aborted" ? "aborted" : "unknown",
          message: message.errorMessage || (stop === "aborted" ? "Step interrupted" : "Request failed"),
        },
      }),
    });
    if (stop === "stop" || stop === "error" || stop === "aborted") {
      messages.push({
        id: entryMessageId(at, entry.id!, 1),
        type: "idle",
        time,
        outcome: stop === "stop" ? "succeeded" : stop === "error" ? "failed" : "interrupted",
      });
    }
  }

  if (model && thinkingLevel) model = { ...model, variant: thinkingLevel };
  return { messages, model, revert };
}
