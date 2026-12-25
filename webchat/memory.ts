/**
 * What omp remembers, for the memory browser: Mnemopi's banks (the shared database and one per
 * folder under `banks/`) and the `local` backend's markdown files. Reading opens the databases
 * read-only. A change is made by an omp of its own running `omp-memory.ts`, so it is omp's
 * `memory_edit` that writes.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { OmpProcess } from "./omp-process";
import type { Processes } from "./processes";
import type { MemoryBank, MemoryCommand, MemoryEntry, MemoryKind, MemoryPage, MemoryReply, OmpFrame } from "./wire";

declare const Bun: { YAML: { parse: (text: string) => unknown } };

const EXTENSION = fileURLToPath(new URL("./omp-memory.ts", import.meta.url));
const AGENT_DIR = join(homedir(), ".omp", "agent");
const MEMORIES = join(AGENT_DIR, "memories");
/** The bank holding the `local` backend's markdown memories; only shown. */
const FILES = "files";
/** Characters of a memory a list row carries; `get` returns all of it. */
const PREVIEW = 600;
/** Starting omp, opening the bank and embedding the new text. */
const TIMEOUT_MS = 120_000;

/** Each kind's table, and what of it is still remembered (not superseded or expired). */
const TABLES: Record<Exclude<MemoryKind, "file">, { from: string; id: string; content: string; source: string; live: boolean; summarised: string }> = {
  memory: { from: "working_memory", id: "id", content: "content", source: "source", live: true, summarised: "consolidated_at IS NOT NULL" },
  summary: { from: "episodic_memory", id: "id", content: "content", source: "source", live: true, summarised: "0" },
  fact: { from: "facts", id: "fact_id", content: "trim(subject || ' ' || predicate || ' ' || object)", source: "NULL", live: false, summarised: "0" },
};

interface Row {
  id: string;
  content: string;
  source: string | null;
  timestamp: string | null;
  summarised: number;
}

export interface ListRequest {
  bank: string;
  kind: MemoryKind;
  query: string;
  offset: number;
  limit: number;
}

export interface Target {
  bank: string;
  kind: MemoryKind;
  id: string;
}

/** Every bank with a database, by name, from omp's `mnemopi.dbPath` and `mnemopi.bank` settings. */
function bankPaths(): Map<string, string> {
  const config = join(AGENT_DIR, "config.yml");
  const parsed = existsSync(config) ? Bun.YAML.parse(readFileSync(config, "utf8")) : undefined;
  const settings = parsed && typeof parsed === "object" && "mnemopi" in parsed ? parsed.mnemopi : undefined;
  const setting = (key: "dbPath" | "bank"): string => {
    const value: unknown = settings && typeof settings === "object" ? Reflect.get(settings, key) : undefined;
    return typeof value === "string" ? value.trim() : "";
  };
  const database = setting("dbPath").replace(/^~(?=$|[\\/])/, homedir()) || join(MEMORIES, "mnemopi", "mnemopi.db");
  const shared = setting("bank").replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "default";
  const paths = new Map<string, string>();
  if (existsSync(database)) paths.set(shared, database);
  const folder = join(dirname(database), "banks");
  if (existsSync(folder)) {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name, "mnemopi.db");
      if (entry.isDirectory() && !paths.has(entry.name) && existsSync(path)) paths.set(entry.name, path);
    }
  }
  return paths;
}

function files(): MemoryEntry[] {
  if (!existsSync(MEMORIES)) return [];
  return readdirSync(MEMORIES, { withFileTypes: true }).flatMap((folder) => {
    if (!folder.isDirectory() || folder.name === "mnemopi") return [];
    return readdirSync(join(MEMORIES, folder.name))
      .filter((name) => name.endsWith(".md"))
      .map((name): MemoryEntry => {
        const path = join(MEMORIES, folder.name, name);
        const id = `${folder.name}/${name}`;
        return { id, kind: "file", content: readFileSync(path, "utf8"), source: id, timestamp: statSync(path).mtime.toISOString() };
      });
  });
}

function entry(kind: MemoryKind, row: Row): MemoryEntry {
  return {
    id: row.id,
    kind,
    content: row.content,
    source: row.source ?? undefined,
    timestamp: row.timestamp ?? undefined,
    summarised: row.summarised ? true : undefined,
  };
}

function read<T>(path: string, run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=5000");
    return run(db);
  } finally {
    db.close();
  }
}

/** The rows of `kind` holding every word of `query`. */
function filter(kind: Exclude<MemoryKind, "file">, query: string): { where: string; values: string[] } {
  const table = TABLES[kind];
  const clauses: string[] = [];
  const values: string[] = [];
  if (table.live) clauses.push("superseded_by IS NULL AND (valid_until IS NULL OR julianday(valid_until) > julianday('now'))");
  for (const word of query.split(/\s+/).filter(Boolean)) {
    clauses.push(`${table.content} LIKE ? ESCAPE '\\'`);
    values.push(`%${word.replace(/[\\%_]/g, "\\$&")}%`);
  }
  return { where: clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "", values };
}

function count(db: DatabaseSync, kind: Exclude<MemoryKind, "file">, query: string): number {
  const { where, values } = filter(kind, query);
  // `count(*)` always answers one row.
  const row = db.prepare(`SELECT count(*) AS n FROM ${TABLES[kind].from}${where}`).get(...values) as { n: number };
  return row.n;
}

export function listMemory(request: ListRequest): MemoryPage {
  const paths = bankPaths();
  const banks: MemoryBank[] = [...paths].map(([id, path]) =>
    read(path, (db) => ({ id, counts: { memory: count(db, "memory", ""), summary: count(db, "summary", ""), fact: count(db, "fact", "") } })),
  );
  const notes = files();
  if (notes.length) banks.push({ id: FILES, counts: { file: notes.length } });
  const bank = (banks.find((candidate) => candidate.id === request.bank) ?? banks[0])?.id ?? "";
  const page: MemoryPage = { banks, bank, kind: request.kind, entries: [], total: 0 };
  if (!bank) return page;
  const end = request.offset + request.limit;
  if (bank === FILES) {
    page.kind = "file";
    const words = request.query.toLowerCase().split(/\s+/).filter(Boolean);
    const found = notes.filter((file) => words.every((word) => file.content.toLowerCase().includes(word)));
    page.total = found.length;
    page.entries = found.slice(request.offset, end).map((file) => ({ ...file, content: file.content.slice(0, PREVIEW) }));
    return page;
  }
  const kind = request.kind === "file" ? "memory" : request.kind;
  page.kind = kind;
  const table = TABLES[kind];
  const { where, values } = filter(kind, request.query);
  read(paths.get(bank)!, (db) => {
    page.total = count(db, kind, request.query);
    const rows = db
      .prepare(
        `SELECT ${table.id} AS id, substr(${table.content}, 1, ${PREVIEW}) AS content, ${table.source} AS source, timestamp,
           ${table.summarised} AS summarised FROM ${table.from}${where} ORDER BY timestamp DESC, rowid DESC LIMIT ? OFFSET ?`,
      )
      .all(...values, request.limit, request.offset) as unknown as Row[];
    page.entries = rows.map((row) => entry(kind, row));
  });
  return page;
}

/** One memory in full; undefined when it is gone. */
export function readMemory({ bank, kind, id }: Target): MemoryEntry | undefined {
  if (kind === "file") return bank === FILES ? files().find((file) => file.id === id) : undefined;
  const path = bankPaths().get(bank);
  if (!path) return undefined;
  const table = TABLES[kind];
  const row = read(path, (db) =>
    db
      .prepare(
        `SELECT ${table.id} AS id, ${table.content} AS content, ${table.source} AS source, timestamp,
           ${table.summarised} AS summarised FROM ${table.from} WHERE ${table.id} = ?`,
      )
      .get(id),
  ) as Row | undefined;
  return row && entry(kind, row);
}

export class Memory {
  /** One change at a time: each has an omp to itself. */
  private last: Promise<unknown> = Promise.resolve();
  private omp: OmpProcess | undefined;

  constructor(
    private readonly command: string[],
    private readonly processes: Processes,
  ) {}

  /** Rewrite a memory, or delete it when there is no `content`. */
  change(target: Target, content?: string): Promise<void> {
    const done = this.last.then(() => this.run(target, content));
    this.last = done.catch(() => {});
    return done;
  }

  private async run({ bank, kind, id }: Target, content: string | undefined): Promise<void> {
    const database = bankPaths().get(bank);
    if (!database) throw new Error("That memory bank no longer exists");
    if (kind !== "memory" && !(kind === "summary" && content === undefined)) throw new Error("omp keeps this read-only");
    // The bank alone, as a session's only one, whatever folder it belongs to; nothing recalled or
    // retained, and no model called. JSON is YAML.
    const overlay = join(tmpdir(), `pishift-memory-${process.pid}.yml`);
    await writeFile(
      overlay,
      JSON.stringify({
        memory: { backend: "mnemopi" },
        mnemopi: { scoping: "global", bank, dbPath: database, autoRecall: false, autoRetain: false, llmMode: "none" },
      }),
    );
    const reply = Promise.withResolvers<MemoryReply>();
    reply.promise.catch(() => {});
    const timer = setTimeout(() => reply.reject(new Error("omp did not answer")), TIMEOUT_MS);
    try {
      const omp = await OmpProcess.start({
        command: this.command,
        args: ["--mode", "rpc-ui", "--no-session", "--no-extensions", "--no-skills", "--no-rules", "--no-title", "--config", overlay, "--extension", EXTENSION],
        cwd: tmpdir(),
        started: (pid) => this.processes.assign("", pid),
        onFrame: (frame: OmpFrame) => {
          if (frame.type === "extension_ui_request" && frame.method === "setStatus" && frame.statusKey === "webchat.memory") {
            reply.resolve(JSON.parse(String(frame.statusText)) as MemoryReply);
          }
        },
      });
      this.omp = omp;
      void omp.exit.then(() => reply.reject(new Error("omp stopped before answering")));
      const command: MemoryCommand =
        content === undefined ? { request: "1", op: "delete", kind, id } : { request: "1", op: "update", kind, id, content };
      await omp.request({ type: "prompt", message: `/webchat-memory ${JSON.stringify(command)}` }, TIMEOUT_MS);
      const { error } = await reply.promise;
      if (error) throw new Error(error);
    } finally {
      clearTimeout(timer);
      await this.close();
    }
  }

  async close(): Promise<void> {
    const omp = this.omp;
    this.omp = undefined;
    await omp?.stop(false);
  }
}
