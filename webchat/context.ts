/**
 * The context panel's breakdown. omp reports the real total per model request; how it splits
 * between prompt, tools and messages is estimated from the text (four characters per token).
 */

import type { Message, ModelRef, OmpState, ToolPart } from "./wire";

type Bucket =
  | "compaction"
  | "files"
  | "shell"
  | "agents"
  | "media"
  | "skills"
  | "agents_local"
  | "mcp"
  | "cm_catalog"
  | "baseline"
  | "reasoning"
  | "chat"
  | "notices";

interface Ref {
  kind: "system" | "tools" | "message";
  messageID?: string;
  name?: string;
}

interface Part {
  slot: "system" | "tools" | "messages";
  role: "system" | "tools" | "user" | "assistant" | "tool";
  category: Bucket;
  title: string;
  text: string;
  chars: number;
  tokens: number;
  ref: Ref;
}

const CHARS_PER_TOKEN = 4;
/** A rough cost for one attached image; its bytes say nothing about its tokens. */
const IMAGE_TOKENS = 1500;
const TEXT_CAP = 20_000;
const TOOL_BUCKETS: Partial<Record<string, Bucket>> = {
  read: "files",
  grep: "files",
  glob: "files",
  edit: "files",
  write: "files",
  patch: "files",
  shell: "shell",
  subagent: "agents",
};
const PROMPT_BLOCKS: { pattern: RegExp; category: Bucket; title: string }[] = [
  { pattern: /<skills>[\s\S]*?<\/skills>/, category: "skills", title: "Skills" },
  { pattern: /<project-context>[\s\S]*?<\/project-context>/, category: "agents_local", title: "Project context" },
];

function part(slot: Part["slot"], role: Part["role"], category: Bucket, title: string, text: string, ref: Ref): Part {
  return { slot, role, category, title, text, chars: text.length, tokens: Math.ceil(text.length / CHARS_PER_TOKEN), ref };
}

function promptParts(state: OmpState): Part[] {
  const parts: Part[] = [];
  const system = (category: Bucket, title: string, text: string): void => {
    if (text.trim()) parts.push(part("system", "system", category, title, text, { kind: "system", name: title }));
  };
  for (const [index, segment] of (state.systemPrompt ?? []).entries()) {
    let rest = segment;
    for (const block of PROMPT_BLOCKS) {
      const found = block.pattern.exec(rest);
      if (!found) continue;
      system(block.category, block.title, found[0]);
      rest = rest.replace(found[0], "");
    }
    const heading = /^#{1,3} +(.+)$/m.exec(rest)?.[1];
    system("baseline", index === 0 ? "System prompt" : (heading ?? "System context"), rest);
  }
  for (const tool of state.dumpTools ?? []) {
    const text = `${tool.description ?? ""}\n${JSON.stringify(tool.parameters ?? {})}`;
    const category = tool.name.startsWith("mcp__") ? "mcp" : "cm_catalog";
    parts.push(part("tools", "tools", category, tool.name, text, { kind: "tools", name: tool.name }));
  }
  return parts;
}

function toolText(tool: ToolPart): string {
  const { state } = tool;
  if (state.status === "streaming") return state.input;
  const output = "content" in state ? (state.content ?? []).map((item) => (item.type === "text" ? item.text : "")) : [];
  return `${JSON.stringify(state.input)}\n${output.join("\n")}`;
}

function toolTitle(tool: ToolPart): string {
  const input = tool.state.status === "streaming" ? {} : tool.state.input;
  const subject = input.path ?? input.command ?? input.pattern ?? input.description ?? input.query;
  return typeof subject === "string" ? `${tool.name}: ${subject.split("\n")[0]!.slice(0, 80)}` : tool.name;
}

function messageParts(messages: Message[]): Part[] {
  const parts: Part[] = [];
  for (const message of messages) {
    const ref: Ref = { kind: "message", messageID: message.id };
    const add = (role: Part["role"], category: Bucket, title: string, text: string): void => {
      parts.push(part("messages", role, category, title, text, ref));
    };
    const headline = (text: string): string => text.trim().split("\n")[0]!.slice(0, 80);
    switch (message.type) {
      case "user":
        add("user", "chat", headline(message.text) || "Prompt", message.text);
        for (const file of message.files ?? []) {
          parts.push({
            ...part("messages", "user", "media", file.name ?? file.mime, "", ref),
            tokens: IMAGE_TOKENS,
          });
        }
        break;
      case "synthetic":
        add("user", "notices", headline(message.text) || "Notice", message.text);
        break;
      case "compaction":
        if (message.summary) add("user", "compaction", "Compaction summary", message.summary);
        break;
      case "shell":
        add("tool", "shell", `! ${headline(message.command)}`, `${message.command}\n${message.output?.output ?? ""}`);
        break;
      case "assistant":
        for (const content of message.content) {
          if (content.type === "tool") {
            add("tool", TOOL_BUCKETS[content.name] ?? "chat", toolTitle(content), toolText(content));
          } else if (content.type === "reasoning") add("assistant", "reasoning", "Thinking", content.text);
          else add("assistant", "chat", headline(content.text) || "Reply", content.text);
        }
        break;
    }
  }
  return parts;
}

/** Everything in the window: the prompt omp sends plus the turns since the last compaction. */
function collect(messages: Message[], state: OmpState) {
  const compactions = messages.filter((message) => message.type === "compaction" && message.status === "completed");
  const live = messages.slice(Math.max(0, messages.indexOf(compactions.at(-1)!)));
  const assistants = live.flatMap((message) => (message.type === "assistant" && message.tokens ? [message] : []));
  const last = assistants.at(-1);
  const tokens = last?.tokens;
  const prompt = tokens ? tokens.input + tokens.cache.read + tokens.cache.write : 0;
  return {
    parts: [...promptParts(state), ...messageParts(live)],
    compactionCount: compactions.length,
    assistants,
    last,
    prompt,
    measured: tokens ? prompt + tokens.output + tokens.reasoning : 0,
  };
}

export interface ContextRequest {
  sessionID: string;
  seq: number;
  messages: Message[];
  state: OmpState;
  model?: ModelRef;
  limit: number;
  includeText: boolean;
}

export function contextUsage({ sessionID, seq, messages, state, model, limit, includeText }: ContextRequest): object {
  const { parts, compactionCount, assistants, last, measured } = collect(messages, state);

  const buckets = new Map<Bucket, { id: Bucket; tokens: number; count: number; items: object[] }>();
  for (const [index, item] of parts.entries()) {
    let bucket = buckets.get(item.category);
    if (!bucket) buckets.set(item.category, (bucket = { id: item.category, tokens: 0, count: 0, items: [] }));
    bucket.tokens += item.tokens;
    bucket.count++;
    bucket.items.push({ id: String(index), label: item.title, tokens: item.tokens, chars: item.chars, ref: item.ref });
  }
  const promptSlot = (slot: Part["slot"]) =>
    parts
      // MCP tools have their own bucket; listing them here too would count them twice.
      .filter((item) => item.slot === slot && item.category !== "mcp")
      .map((item) => ({
        label: item.title,
        source: "omp",
        chars: item.chars,
        tokens: item.tokens,
        text: includeText ? item.text.slice(0, TEXT_CAP) : undefined,
      }));

  const session = { input: 0, cacheRead: 0, cacheWrite: 0 };
  let previous = 0;
  const steps = assistants.map((message, index) => {
    const { input, output, reasoning, cache } = message.tokens!;
    session.input += input;
    session.cacheRead += cache.read;
    session.cacheWrite += cache.write;
    const prompt = input + cache.read + cache.write;
    const tool = message.content.find((content) => content.type === "tool");
    const step = {
      seq: index,
      messageID: message.id,
      prompt,
      input,
      output,
      reasoning,
      cacheRead: cache.read,
      cacheWrite: cache.write,
      delta: prompt - previous,
      primary: tool ? (TOOL_BUCKETS[tool.name] ?? "chat") : "chat",
      label: tool ? tool.name : "reply",
    };
    previous = prompt;
    return step;
  });

  const media = parts.filter((item) => item.category === "media");
  const tokens = last?.tokens;
  return {
    data: {
      sessionID,
      throughSeq: seq,
      compacted: compactionCount > 0,
      compactionCount,
      estimatedTotal: parts.reduce((sum, item) => sum + item.tokens, 0),
      window: {
        measured,
        limit,
        lastOutput: tokens?.output ?? 0,
        lastReasoning: tokens?.reasoning ?? 0,
        model: last?.model ?? model,
      },
      cache: {
        last: {
          input: tokens?.input ?? 0,
          cacheRead: tokens?.cache.read ?? 0,
          cacheWrite: tokens?.cache.write ?? 0,
        },
        session,
        misses: 0,
      },
      media: { count: media.length, bytes: 0 },
      prompt: { source: "estimated", system: promptSlot("system"), tools: promptSlot("tools") },
      buckets: [...buckets.values()],
      steps,
    },
  };
}

export function contextRaw({ sessionID, seq, messages, state, model }: ContextRequest): object {
  const { parts, last, prompt } = collect(messages, state);
  let offsetTokens = 0;
  return {
    data: {
      sessionID,
      throughSeq: seq,
      source: "estimated",
      model: last?.model ?? model,
      measuredPrompt: prompt,
      parts: parts.map(({ text, ...item }, index) => {
        const entry = { index, wire: item.slot, ...item, offsetTokens, text: text.slice(0, TEXT_CAP) };
        offsetTokens += item.tokens;
        return entry;
      }),
    },
  };
}
