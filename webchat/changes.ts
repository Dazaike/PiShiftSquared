/**
 * The file changes a run made, one per hunk, and taking one of them back out of its file.
 * Shared by the bridge and the extension it loads into omp: only types are imported from either.
 */

import { createHash } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { SessionRecord, Store } from "./store";
import type { FileDiff, Message } from "./wire";

const CONTEXT = 3;
const STALE = "The file changed since then; nothing was undone.";

/** A file's lines without their endings, a BOM or the final newline. */
function bareLines(text: string): string[] {
  const lines = (text.startsWith("\uFEFF") ? text.slice(1) : text).split("\n").map((line) => line.replace(/\r$/, ""));
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

const counted = (lines: string[], sign: "+" | "-"): number => lines.filter((line) => line.startsWith(sign)).length;

/** One entry per `@@` hunk, each still a whole patch of its file. */
export function splitHunks(file: FileDiff): FileDiff[] {
  const at = file.patch.search(/^@@ /m);
  if (at < 0) return [file];
  const header = file.patch.slice(0, at);
  return file.patch
    .slice(at)
    .split(/^(?=@@ )/m)
    .map((hunk) => {
      const lines = hunk.split("\n");
      return { ...file, patch: header + hunk, additions: counted(lines, "+"), deletions: counted(lines, "-") };
    });
}

/** The patch from `before` (null for a new file) to `after`, as one hunk; none if their lines match. */
export function writePatch(path: string, before: string | null, after: string): FileDiff | undefined {
  const a = before === null ? [] : bareLines(before);
  const b = bareLines(after);
  const shorter = Math.min(a.length, b.length);
  let head = 0;
  while (head < shorter && a[head] === b[head]) head++;
  if (head === a.length && head === b.length) return undefined;
  let tail = 0;
  while (tail < shorter - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const start = Math.max(0, head - CONTEXT);
  const kept = Math.min(CONTEXT, tail);
  const aEnd = a.length - tail + kept;
  const bEnd = b.length - tail + kept;
  const body = [
    ...a.slice(start, head).map((line) => ` ${line}`),
    ...a.slice(head, a.length - tail).map((line) => `-${line}`),
    ...b.slice(head, b.length - tail).map((line) => `+${line}`),
    ...a.slice(a.length - tail, aEnd).map((line) => ` ${line}`),
  ];
  const range = (end: number): string => `${end > start ? start + 1 : start},${end - start}`;
  return {
    file: path,
    patch: `--- a/${path}\n+++ b/${path}\n@@ -${range(aEnd)} +${range(bEnd)} @@\n${body.join("\n")}\n`,
    additions: counted(body, "+"),
    deletions: counted(body, "-"),
    status: before === null ? "added" : "modified",
  };
}

interface Changed {
  at: number;
  file: FileDiff;
}

/** `file` as named from `directory`, so calls naming it either way agree; as it was if outside. */
function local(directory: string, file: string): string {
  const inside = relative(directory, resolve(directory, file));
  return !inside || inside.startsWith(`..${sep}`) || isAbsolute(inside) ? file : inside.replaceAll("\\", "/");
}

/** What the completed tool calls in `messages` report having changed. */
function changedBy(messages: Message[], directory: string): Changed[] {
  const changed: Changed[] = [];
  for (const message of messages) {
    if (message.type !== "assistant") continue;
    for (const part of message.content) {
      if (part.type !== "tool" || part.state.status !== "completed") continue;
      const list = part.state.metadata?.files ?? part.state.metadata?.changes;
      if (!Array.isArray(list)) continue;
      for (const file of list as FileDiff[]) {
        if (typeof file?.file === "string" && typeof file.patch === "string") {
          changed.push({ at: part.time.completed ?? part.time.created, file: { ...file, file: local(directory, file.file) } });
        }
      }
    }
  }
  return changed;
}

/**
 * One run's changes, its subagents' among them: the run `from` begins, or else the latest. One
 * entry per hunk, in the order made.
 */
export function runChanges(store: Store, record: SessionRecord, from?: string): FileDiff[] {
  const messages = store.visible(record);
  let start: number;
  if (from) start = messages.findIndex((message) => message.id === from);
  else {
    const last = messages.at(-1)?.type === "idle" ? messages.length - 1 : messages.length;
    const previous = messages.findLastIndex((message, index) => index < last && message.type === "idle");
    const prompt = messages.findIndex((message, index) => index > previous && message.type === "user");
    start = prompt < 0 ? previous + 1 : prompt;
  }
  if (start < 0 || start >= messages.length) return [];
  let end = messages.findIndex((message, index) => index > start && message.type === "idle");
  if (end < 0) end = messages.length;
  const since = messages[start]!.time.created;
  // A background subagent may still edit between this run and the next.
  const until = messages[end + 1]?.time.created ?? Infinity;
  const children = store
    .subagents(record)
    .flatMap((child) => changedBy(store.visible(child), record.directory))
    .filter((change) => change.at >= since && change.at < until);
  return [...changedBy(messages.slice(start, end), record.directory), ...children].flatMap((change) => splitHunks(change.file));
}

/** Hunks gathered under their file, as one patch each. */
export function byFile(hunks: FileDiff[]): FileDiff[] {
  const files = new Map<string, FileDiff>();
  for (const hunk of hunks) {
    const known = files.get(hunk.file);
    if (!known) files.set(hunk.file, { ...hunk });
    else {
      known.patch += hunk.patch.slice(hunk.patch.search(/^@@ /m));
      known.additions += hunk.additions;
      known.deletions += hunk.deletions;
      if (hunk.status === "deleted") known.status = "deleted";
    }
  }
  return [...files.values()];
}

/** Note on each run's last step which files it changed, as the app's card asks of a loaded chat. */
export function markChanged(store: Store, record: SessionRecord): void {
  const messages = record.messages;
  if (!messages) return;
  const children = store.subagents(record).flatMap((child) => changedBy(store.visible(child), record.directory));
  let start = 0;
  for (let end = 0; end <= messages.length; end++) {
    if (end < messages.length && messages[end]!.type !== "idle") continue;
    const run = messages.slice(start, end);
    start = end + 1;
    const last = run.findLast((message) => message.type === "assistant");
    if (last?.type !== "assistant") continue;
    const since = run[0]!.time.created;
    const until = messages[end + 1]?.time.created ?? Infinity;
    const changed = [...changedBy(run, record.directory), ...children.filter((change) => change.at >= since && change.at < until)];
    if (changed.length) last.snapshot = { files: [...new Set(changed.map((change) => change.file.file))] };
  }
}

/** A change's identity, for remembering what was said about it. */
export const changeKey = (file: FileDiff): string =>
  createHash("sha1").update(`${file.file}\0${file.patch}`).digest("hex");

interface Hunk {
  /** Where the new side stood when the change was made, counted from 0. */
  at: number;
  before: string[];
  after: string[];
}

function parseHunk(patch: string): Hunk {
  const lines = patch.split("\n");
  const header = lines.findIndex((line) => line.startsWith("@@ "));
  const range = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(lines[header] ?? "");
  if (!range) throw new Error(STALE);
  const before: string[] = [];
  const after: string[] = [];
  for (const line of lines.slice(header + 1)) {
    const sign = line[0];
    if (sign === " " || sign === "-") before.push(line.slice(1));
    if (sign === " " || sign === "+") after.push(line.slice(1));
  }
  const start = Number(range[1]);
  // An empty new side counts from the line before it.
  return { at: range[2] === "0" ? start : start - 1, before, after };
}

/** Where `side` stands in `lines`: at `at`, or else the only place it does. */
function locate(lines: string[], side: string[], at: number): number {
  const found = (index: number): boolean => side.every((line, offset) => lines[index + offset] === line);
  if (!side.length) {
    if (lines.length) throw new Error(STALE);
    return 0;
  }
  if (at >= 0 && at + side.length <= lines.length && found(at)) return at;
  let only = -1;
  for (let index = 0; index + side.length <= lines.length; index++) {
    if (!found(index)) continue;
    if (only >= 0) throw new Error(STALE);
    only = index;
  }
  if (only < 0) throw new Error(STALE);
  return only;
}

/** `text` with the hunk's new side put back to its old one, endings and BOM as they were. */
function reversed(text: string, hunk: Hunk): string {
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const body = text.slice(bom.length);
  const parts = body ? body.split(/(?<=\n)/) : [];
  const lines = parts.map((part) => part.replace(/\r?\n$/, ""));
  const index = locate(lines, hunk.after, hunk.at);
  const eol = (parts[index] ?? parts[0])?.endsWith("\r\n") ? "\r\n" : "\n";
  const terminated = index + hunk.after.length < parts.length || (parts.at(-1)?.endsWith("\n") ?? true);
  const old = hunk.before.map((line, offset) => (offset < hunk.before.length - 1 || terminated ? line + eol : line));
  if (old.length && index && !parts[index - 1]!.endsWith("\n")) parts[index - 1] += eol;
  parts.splice(index, hunk.after.length, ...old);
  return bom + parts.join("");
}

async function bytesOf(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Take one hunk back out of its file. Throws, leaving the file alone, if it no longer fits. */
export async function undoChange(directory: string, change: FileDiff): Promise<void> {
  const path = resolve(directory, change.file);
  const hunk = parseHunk(change.patch);
  const bytes = await bytesOf(path);
  if (change.status === "deleted") {
    if (bytes) throw new Error(STALE);
    await writeFile(path, `${hunk.before.join("\n")}\n`, { flag: "wx" });
    return;
  }
  if (!bytes) throw new Error(STALE);
  const text = bytes.toString("utf8");
  // Rewriting anything that isn't UTF-8 would corrupt it.
  if (!Buffer.from(text, "utf8").equals(bytes)) throw new Error("The file is not UTF-8 text; nothing was undone.");
  if (change.status === "added") {
    const lines = bareLines(text);
    if (lines.length !== hunk.after.length || lines.some((line, index) => line !== hunk.after[index])) {
      throw new Error(STALE);
    }
    await rm(path);
    return;
  }
  const next = reversed(text, hunk);
  const temporary = `${path}.webchat-undo`;
  await writeFile(temporary, next);
  try {
    // Written while we worked: leave their version.
    if (!(await bytesOf(path))?.equals(bytes)) throw new Error(STALE);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}
