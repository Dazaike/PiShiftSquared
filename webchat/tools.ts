/** omp tool calls and results in the names and shapes OpenCode's tool cards read. */

import { readFileSync, statSync } from "node:fs";
import { parseAskForm, toQuestionAnswers, toQuestions } from "./ask";
import { textOf, type FileDiff, type Metadata, type OmpToolResult, type ToolContent } from "./wire";

export interface ToolView {
  name: string;
  input: Metadata;
}

interface EditResult {
  path?: string;
  diff?: string;
  op?: string;
}

interface ToolDetails extends EditResult {
  perFileResults?: EditResult[];
  truncation?: unknown;
  truncated?: boolean;
  meta?: { truncation?: unknown };
  matchCount?: number;
  fileCount?: number;
  exitCode?: number;
  timedOut?: boolean;
  /** Set once omp has moved the command to the background. */
  async?: { jobId?: string; state?: string };
  phases?: { tasks?: { status?: string }[] }[];
  answers?: { name?: string; answer?: unknown }[];
}

const DIFF_LINE = /^([ +-])\s*(\d+)\|(.*)$/;
const READ_SELECTOR = /:(raw|conflicts|-\d+|\d+(?:[-+]\d*)?(?:,\d+(?:[-+]\d*)?)*)$/;
const HASHLINE_HEADER = /^\[([^\]\n#]+)(?:#[0-9A-F]{4})?\]\s*$/gm;
const PATCH_HEADER = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm;

/** Turn omp's numbered diff (`-4|old`, `+4|new`, ` 3|context`) into a unified diff. */
export function unifiedDiff(file: string, diff: string): { patch: string; additions: number; deletions: number } {
  let patch = `--- a/${file}\n+++ b/${file}\n`;
  let additions = 0;
  let deletions = 0;
  let body = "";
  let oldStart = 0;
  let newNumber = 0;
  let oldCount = 0;
  let newCount = 0;
  let contextCount = 0;

  const flush = (): void => {
    if (!body) return;
    // Lines added minus removed by the earlier hunks.
    const delta = additions - deletions;
    let from = oldStart;
    let to: number;
    if (oldCount === 0) {
      to = newNumber;
      from = to - delta - 1;
    } else to = from + delta - (newCount === 0 ? 1 : 0);
    patch += `@@ -${from},${oldCount} +${to},${newCount} @@\n${body}`;
    additions += newCount - contextCount;
    deletions += oldCount - contextCount;
    body = "";
    oldStart = newNumber = oldCount = newCount = contextCount = 0;
  };

  for (const line of diff.split("\n")) {
    const match = DIFF_LINE.exec(line.endsWith("\r") ? line.slice(0, -1) : line);
    if (!match) {
      flush();
      continue;
    }
    const [, sign, number, text] = match;
    if (sign === "+") {
      newNumber ||= Number(number);
      newCount++;
    } else {
      oldStart ||= Number(number);
      oldCount++;
      if (sign === " ") {
        newCount++;
        contextCount++;
      }
    }
    body += `${sign}${text}\n`;
  }
  flush();
  return { patch, additions, deletions };
}

export function fileDiffs(details: unknown): FileDiff[] {
  const result = (details ?? {}) as ToolDetails;
  const entries = result.perFileResults ?? [result];
  const files: FileDiff[] = [];
  for (const entry of entries) {
    if (!entry.diff || !entry.path) continue;
    files.push({
      file: entry.path,
      ...unifiedDiff(entry.path, entry.diff),
      status: entry.op === "create" ? "added" : entry.op === "delete" ? "deleted" : "modified",
    });
  }
  return files;
}

/** A file a command changed, shown as a card of its own after the command. */
export interface FileCard {
  name: "edit" | "write";
  input: Metadata;
  metadata: Metadata;
}

/** A written file's text is shown up to this size. */
const WRITTEN_BYTES = 100_000;

/**
 * The files a shell command or eval cell changed, from what omp reports beside its output: edits
 * with their diffs, and new writes with their text while the file is still as that command left it.
 * A program the shell merely ran (a Python script, say) leaves no record.
 */
export function shellCards(ompName: string, details: unknown, finishedAt: number): FileCard[] {
  if (ompName !== "bash" && ompName !== "eval") return [];
  const changes =
    (details as { changes?: { tool?: string; inner?: EditResult & { resolvedPath?: string } }[] } | undefined)?.changes ?? [];
  const cards: FileCard[] = [];
  for (const { tool, inner } of changes) {
    const path = inner?.path ?? inner?.resolvedPath;
    if ((tool !== "edit" && tool !== "write") || !path) continue;
    const [file] = fileDiffs(inner);
    if (file) cards.push({ name: "edit", input: { path, oldString: "", newString: "" }, metadata: { files: [file] } });
    else if (tool === "edit") cards.push({ name: "edit", input: { path, oldString: "", newString: "" }, metadata: {} });
    else {
      let content = "";
      try {
        const stat = statSync(path);
        // Changed since (a later command, or a reload of an old chat): its text would mislead.
        if (stat.size <= WRITTEN_BYTES && stat.mtimeMs <= finishedAt + 2000) content = readFileSync(path, "utf8");
      } catch {
        // Gone or unreadable: the card still names it.
      }
      cards.push({ name: "write", input: { path, content }, metadata: {} });
    }
  }
  return cards;
}

/** One command of a chain, and how far omp's shell has got with it. */
export interface ShellStep {
  text: string;
  state: "pending" | "running" | "done" | "failed";
  ms?: number;
}

/** The part of omp's shell trace read here (`@oh-my-pi/pi-wire`). */
interface ShellTrace {
  script?: string;
  units?: { at?: number; bytes: number; nodes: { k: string; lo: number; hi: number; state: string; ns?: number }[] }[];
}

const STEP_LIMIT = 40;

/** Splits commands the shell has not reached yet; a heredoc is left whole. */
function splitCommands(script: string): string[] {
  if (script.includes("<<")) return [script.trim()];
  const parts: string[] = [];
  let quote = "";
  let depth = 0;
  let start = 0;
  for (let i = 0; i < script.length; i++) {
    const char = script[i]!;
    if (quote) {
      if (char === "\\" && quote === '"') i++;
      else if (char === quote) quote = "";
    } else if (char === "\\") i++;
    else if (char === "'" || char === '"' || char === "`") quote = char;
    else if (char === "(" || char === "{") depth++;
    else if (char === ")" || char === "}") depth--;
    else if (depth <= 0) {
      const pair = (char === "&" || char === "|") && script[i + 1] === char;
      if (!pair && char !== ";" && char !== "\n") continue;
      parts.push(script.slice(start, i));
      if (pair) i++;
      start = i + 1;
    }
  }
  parts.push(script.slice(start));
  return parts.map((part) => part.trim()).filter(Boolean);
}

/** The commands of a running chain, or nothing for a single command. */
export function shellSteps(details: unknown): ShellStep[] | undefined {
  const trace = (details as { trace?: ShellTrace } | undefined)?.trace;
  if (!trace?.script || !trace.units) return undefined;
  const script = Buffer.from(trace.script);
  const steps: ShellStep[] = [];
  let reached = 0;
  for (const unit of trace.units.filter((unit) => unit.at !== undefined).sort((a, b) => a.at! - b.at!)) {
    const text = script.subarray(unit.at, unit.at! + unit.bytes).toString().trim();
    reached = Math.max(reached, unit.at! + unit.bytes);
    if (!text) continue;
    const root = unit.nodes.find((node) => node.k !== "word" && node.lo === 0 && node.hi === unit.bytes);
    const state = unit.nodes.some((node) => node.state === "running")
      ? "running"
      : root?.state === "ok"
        ? "done"
        : root?.state === "fail"
          ? "failed"
          : "pending";
    const ns = unit.nodes.reduce((sum, node) => sum + (node.k === "simple" ? (node.ns ?? 0) : 0), 0);
    steps.push({ text, state, ...(state !== "running" && ns > 0 && { ms: Math.round(ns / 1e6) }) });
  }
  const rest = script.subarray(reached).toString().replace(/^[\s;&|]+/, "");
  if (rest) steps.push(...splitCommands(rest).map((text): ShellStep => ({ text, state: "pending" })));
  return steps.length > 1 ? steps.slice(0, STEP_LIMIT) : undefined;
}

function editTargets(args: Metadata): string[] {
  if (typeof args.path === "string") return [args.path];
  if (typeof args.input !== "string") return [];
  const paths = new Set<string>();
  for (const pattern of [HASHLINE_HEADER, PATCH_HEADER]) {
    for (const match of args.input.matchAll(pattern)) paths.add(match[1]!.trim());
  }
  return [...paths];
}

function readInput(path: string): Metadata {
  let offset: number | undefined;
  let limit: number | undefined;
  for (;;) {
    const match = READ_SELECTOR.exec(path);
    // Index 1 is a drive colon, never a selector.
    if (!match || match.index <= 1) break;
    const range = /^(\d+)(?:([-+])(\d*))?/.exec(match[1]!);
    if (range) {
      const [, start, operator, end] = range;
      offset = Number(start);
      if (!operator) limit = 1;
      else if (end) limit = operator === "+" ? Number(end) : Number(end) - offset + 1;
      else limit = undefined;
    }
    path = path.slice(0, match.index);
  }
  return { path, ...(offset !== undefined && { offset }), ...(limit !== undefined && { limit }) };
}

/** Drop omp's intent field and the explicit nulls some providers send. */
function cleanArgs(args: Metadata): Metadata {
  const out: Metadata = {};
  for (const [key, value] of Object.entries(args)) if (key !== "i" && value !== null) out[key] = value;
  return out;
}

/** The agent a `write` to `agent://<id>` talks to; its `/model` and `/effort` settings aren't messages. */
function messageTarget(path: unknown): string | undefined {
  if (typeof path !== "string" || !path.startsWith("agent://")) return undefined;
  const target = path.slice("agent://".length).split("?")[0]!;
  return target && !/\/(model|effort)$/.test(target) ? target : undefined;
}

/** Whether enough of a streaming call has arrived to name its card, which is fixed once shown. */
export function nameSettled(ompName: string, args: Metadata | undefined): boolean {
  // An edit's card depends on how many files its arguments name.
  if (ompName === "edit" || ompName === "ast_edit") return false;
  // A write may be a message: its path must be whole, which a key after it shows.
  if (ompName !== "write") return true;
  return typeof args?.path === "string" && Object.keys(args).at(-1) !== "path";
}

export function describeTool(
  ompName: string,
  rawArgs: Metadata | undefined,
  context: { cwd: string; intent?: string; details?: unknown },
): ToolView {
  const args = cleanArgs(rawArgs ?? {});
  const intent = typeof rawArgs?.i === "string" ? rawArgs.i : context.intent;
  const details = context.details as ToolDetails | undefined;
  switch (ompName) {
    case "read":
      return { name: "read", input: readInput(String(args.path ?? "")) };
    case "grep":
      return { name: "grep", input: { pattern: args.pattern, ...(args.path !== undefined && { path: args.path }) } };
    case "glob":
      return { name: "glob", input: { pattern: args.path ?? "." } };
    case "bash":
      return {
        name: "shell",
        input: {
          command: args.command ?? "",
          workdir: args.cwd ?? context.cwd,
          ...(intent && { description: intent }),
        },
      };
    case "eval":
      return {
        name: "shell",
        input: {
          command: args.code ?? "",
          description: intent || [args.language, args.title].filter(Boolean).join(": "),
          language: args.language ?? "eval",
        },
      };
    case "write": {
      const to = messageTarget(args.path);
      if (to === undefined) return { name: "write", input: { path: args.path, content: args.content ?? "" } };
      const said = String(args.content ?? "").trim().split("\n", 1)[0]!.slice(0, 200);
      return { name: "agent_message", input: { name: to, description: said } };
    }
    case "edit":
    case "ast_edit": {
      const files = fileDiffs(details);
      // `ast_edit` previews carry no diff, so it only becomes an edit card when one arrives.
      if (ompName === "ast_edit" && !files.length) break;
      const targets = files.length ? files.map((file) => file.file) : editTargets(args);
      if (targets.length > 1) return { name: "patch", input: { patchText: args.input ?? "" } };
      return { name: "edit", input: { path: targets[0] ?? "", oldString: "", newString: "" } };
    }
    case "task": {
      const tasks = (Array.isArray(args.tasks) ? args.tasks : [args]) as { name?: string; agent?: string; task?: string }[];
      return {
        name: "subagent",
        input: {
          agent: tasks[0]?.agent ?? "task",
          description: tasks.map((task) => task.name ?? task.task?.split("\n")[0] ?? "task").join(", "),
          prompt: args.context ?? tasks[0]?.task ?? "",
        },
      };
    }
    case "web_search":
      return { name: "websearch", input: { query: args.query } };
    case "ask":
      return { name: "question", input: { questions: toQuestions(parseAskForm(String(args.html ?? ""))) } };
    case "todo": {
      const tasks = details?.phases?.flatMap((phase) => phase.tasks ?? []);
      const description = tasks
        ? `${tasks.filter((task) => task.status === "completed").length}/${tasks.length} done`
        : String(args.op ?? "todo");
      return { name: "todo", input: { description } };
    }
  }
  if (ompName.startsWith("mcp__")) {
    return { name: ompName.slice(5).replace("_", "."), input: args };
  }
  return { name: ompName, input: intent ? { description: intent, ...args } : args };
}

export function toolMetadata(
  ompName: string,
  args: Metadata | undefined,
  result: OmpToolResult | undefined,
  running: boolean,
): Metadata {
  const details = (result?.details ?? {}) as ToolDetails;
  const truncated = Boolean(details.truncated || details.truncation || details.meta?.truncation);
  switch (ompName) {
    case "read":
      return { truncated };
    case "grep":
      return { matches: details.matchCount ?? 0, truncated };
    case "glob":
      return { count: details.fileCount ?? 0, truncated };
    case "bash":
    case "eval":
      return {
        status: running ? "running" : details.timedOut ? "timeout" : "exited",
        ...(!running && { exit: details.exitCode ?? 0 }),
        output: textOf(result?.content),
        truncated,
        // A chain's commands, so the app can follow which one runs.
        ...(running && { steps: shellSteps(details) }),
        // Moved to the background: this result is only a preview, and the job goes on.
        ...(!running && details.async && { job: details.async.jobId }),
      };
    case "edit":
    case "ast_edit": {
      const files = fileDiffs(details);
      return files.length ? { files } : {};
    }
    case "task":
      return { status: running ? "running" : "completed" };
    case "ask":
      return details.answers
        ? { answers: toQuestionAnswers(parseAskForm(String(args?.html ?? "")), details.answers) }
        : {};
    default:
      return {};
  }
}

/** Tool result content for the UI; the schema requires at least one item. */
export function toolContent(result: OmpToolResult | undefined): ToolContent[] {
  const content: ToolContent[] = [];
  for (const block of result?.content ?? []) {
    if (block.type === "text") content.push({ type: "text", text: block.text ?? "" });
    else if (block.type === "image" && block.data && !block.data.startsWith("blob:")) {
      const mime = block.mimeType ?? "image/png";
      content.push({ type: "file", uri: `data:${mime};base64,${block.data}`, mime });
    }
  }
  return content.length ? content : [{ type: "text", text: "" }];
}
