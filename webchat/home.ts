/** The Home page's numbers, from omp's own stats database, and the folder's uncommitted files. */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readSessionHeader } from "./history";

const STATS_DB = join(homedir(), ".omp", "stats.db");
const DAY_MS = 86_400_000;
const RANGES: Record<string, number> = { "1y": 365, "6mo": 182, "3mo": 91, "30d": 30, "7d": 7 };
const CHANGES = 50;
const SPEND_ROWS = 8;

/**
 * What the range's requests cost at list price (on a subscription that isn't a bill), by every
 * agent omp records: main sessions, subagents, advisors and background calls such as titles.
 * Only what omp has synced into its stats database is here.
 */
export interface Spend {
  cost: number;
  /** The part of `cost` subagents spent. */
  subagentCost: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Requests omp had no price for, so `cost` leaves them out. */
  unpriced: number;
  /** When the newest request counted was made, as local words: `Dec 24, 2:41 PM`. */
  until?: string;
  /** Every local day of the range, oldest first. */
  days: { day: string; cost: number; tokens: number }[];
  /** The costliest models and project folders; the counts are of all of them. */
  models: SpendRow[];
  modelCount: number;
  projects: SpendRow[];
  projectCount: number;
}

export interface SpendRow {
  name: string;
  cost: number;
  tokens: number;
}

export interface HomeStats {
  sessions: number;
  messages: number;
  totalTokens: number;
  activeDays: number;
  currentStreak: number;
  longestStreak: number;
  /** Local hour of day, 0 to 23; absent without any activity. */
  peakHour?: number;
  favoriteModel?: string;
  /** Replies per day for the last 53 weeks, from a Sunday up to today, whatever the range. */
  heat: number[];
  models: { model: string; messages: number; tokens: number }[];
  spend: Spend;
}

export interface Change {
  status: string;
  path: string;
}

/** `YYYY-MM-DD` of a local day. */
function dayKey(date: Date): string {
  const two = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

/** Runs of consecutive days: the one reaching today or yesterday, and the longest. */
export function streaks(days: string[], today: Date): { current: number; longest: number } {
  const active = new Set(days);
  const at = (back: number): string => dayKey(new Date(today.getFullYear(), today.getMonth(), today.getDate() - back));
  let current = 0;
  // Today not yet worked in doesn't end a run.
  for (let back = active.has(at(0)) ? 0 : 1; active.has(at(back)); back++) current++;
  let longest = 0;
  let run = 0;
  let previous = 0;
  for (const day of [...active].sort()) {
    // Noon, so a daylight saving shift can't round a day apart to none or two.
    const noon = Date.parse(`${day}T12:00:00`);
    run = Math.round((noon - previous) / DAY_MS) === 1 ? run + 1 : 1;
    previous = noon;
    longest = Math.max(longest, run);
  }
  return { current, longest };
}

/** One count a day, column by column: 52 whole weeks, then this week up to today. */
export function heatmap(days: { day: string; count: number }[], today: Date): number[] {
  const counts = new Map(days.map(({ day, count }) => [day, count]));
  const length = 52 * 7 + today.getDay() + 1;
  return Array.from({ length }, (_, index) =>
    counts.get(dayKey(new Date(today.getFullYear(), today.getMonth(), today.getDate() - (length - 1 - index)))) ?? 0,
  );
}

const NO_SPEND: Spend = {
  cost: 0, subagentCost: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, unpriced: 0,
  days: [], models: [], modelCount: 0, projects: [], projectCount: 0,
};

/** The folder a project's sessions ran in, from one of them; omp's name for it when none is left. */
function projectPath(db: DatabaseSync, folder: string): string {
  const row = db.prepare("SELECT session_file FROM messages WHERE folder = ? AND agent_type = 'main' ORDER BY id DESC LIMIT 1").get(folder) as
    | { session_file: string }
    | undefined;
  return (row && readSessionHeader(row.session_file).cwd) || folder;
}

/** `since` is a local midnight, so the hourly rollup cuts exactly there (in whole-hour time zones). */
function spendSince(db: DatabaseSync, since: number, span: number, now: Date): Spend {
  const totals = db
    .prepare(
      `SELECT total(cost_total) AS cost, total(cost_total) FILTER (WHERE agent_type = 'subagent') AS subagentCost,
        total(input_tokens) AS inputTokens, total(output_tokens) AS outputTokens,
        total(cache_read_tokens) AS cacheReadTokens, total(cache_write_tokens) AS cacheWriteTokens,
        total(unpriced) AS unpriced, max(last_ts) AS until
      FROM message_rollup WHERE bucket >= ?`,
    )
    .get(since) as Pick<Spend, "cost" | "subagentCost" | "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "unpriced"> & { until: number | null };
  const by = <T>(key: string): T[] =>
    db
      .prepare(`SELECT ${key} AS name, total(cost_total) AS cost, total(total_tokens) AS tokens FROM message_rollup WHERE bucket >= ? GROUP BY name ORDER BY cost DESC, tokens DESC`)
      .all(since) as T[];
  const daily = new Map(by<SpendRow>("date(bucket / 1000, 'unixepoch', 'localtime')").map((row) => [row.name, row]));
  const models = by<SpendRow>("model");
  const projects = by<SpendRow>("folder");
  return {
    ...totals,
    until: totals.until === null ? undefined : new Date(totals.until).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }),
    days: Array.from({ length: span }, (_, index) => {
      const day = dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - (span - 1 - index)));
      return { day, cost: daily.get(day)?.cost ?? 0, tokens: daily.get(day)?.tokens ?? 0 };
    }),
    models: models.slice(0, SPEND_ROWS).map(({ name, cost, tokens }) => ({ name, cost, tokens })),
    modelCount: models.length,
    projects: projects.slice(0, SPEND_ROWS).map(({ name, cost, tokens }) => ({ name: projectPath(db, name), cost, tokens })),
    projectCount: projects.length,
  };
}

export function homeStats(range: string, now = new Date(), path = STATS_DB): HomeStats {
  const empty: HomeStats = { sessions: 0, messages: 0, totalTokens: 0, activeDays: 0, currentStreak: 0, longestStreak: 0, heat: [], models: [], spend: NO_SPEND };
  if (!existsSync(path)) return empty;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    // omp creates the file before its tables.
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'message_rollup'").get()) return empty;
    const span = RANGES[range] ?? RANGES["1y"]!;
    // Whole local days, today included.
    const since = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (span - 1)).getTime();
    const local = "date(bucket / 1000, 'unixepoch', 'localtime')";
    const all = <T>(sql: string, from: number): T[] => db.prepare(sql).all(from) as T[];

    // Sessions of their own sit directly in a folder under `sessions`; subagents' nest deeper.
    const files = all<{ session_file: string }>("SELECT session_file FROM session_rollup WHERE requests > 0 AND ended_at >= ?", since);
    const sessions = files.filter((row) => /[\\/]sessions[\\/][^\\/]+[\\/][^\\/]+\.jsonl$/.test(row.session_file)).length;
    const replies = all<{ n: number | null }>("SELECT sum(requests) AS n FROM message_rollup WHERE agent_type = 'main' AND bucket >= ?", since)[0]?.n ?? 0;
    const prompts = all<{ n: number }>("SELECT count(*) AS n FROM user_messages WHERE timestamp >= ?", since)[0]?.n ?? 0;
    const tokens = all<{ n: number | null }>("SELECT sum(total_tokens) AS n FROM message_rollup WHERE bucket >= ?", since)[0]?.n ?? 0;
    const active = all<{ day: string }>(`SELECT DISTINCT ${local} AS day FROM message_rollup WHERE agent_type = 'main' AND bucket >= ?`, since);
    const year = all<{ day: string; count: number }>(
      `SELECT ${local} AS day, sum(requests) AS count FROM message_rollup WHERE agent_type = 'main' AND bucket >= ? GROUP BY day ORDER BY day`,
      now.getTime() - 371 * DAY_MS,
    );
    const hour = all<{ hour: string }>(
      "SELECT strftime('%H', bucket / 1000, 'unixepoch', 'localtime') AS hour FROM message_rollup WHERE agent_type = 'main' AND bucket >= ? GROUP BY hour ORDER BY sum(requests) DESC LIMIT 1",
      since,
    )[0];
    const models = all<{ model: string; messages: number; tokens: number }>(
      "SELECT model, sum(requests) AS messages, sum(total_tokens) AS tokens FROM message_rollup WHERE agent_type = 'main' AND bucket >= ? GROUP BY model ORDER BY messages DESC LIMIT 8",
      since,
    );
    const run = streaks(active.map((row) => row.day), now);
    return {
      sessions,
      messages: replies + prompts,
      totalTokens: tokens,
      activeDays: active.length,
      currentStreak: run.current,
      longestStreak: run.longest,
      peakHour: hour ? Number(hour.hour) : undefined,
      favoriteModel: models[0]?.model,
      heat: heatmap(year, now),
      models: models.map(({ model, messages, tokens }) => ({ model, messages, tokens })),
      spend: spendSince(db, since, span, now),
    };
  } finally {
    db.close();
  }
}

/** Uncommitted files of `directory`; none when it isn't a git checkout. */
export function changedFiles(directory: string): Promise<Change[]> {
  const { promise, resolve } = Promise.withResolvers<Change[]>();
  execFile("git", ["status", "--porcelain", "--untracked-files=normal"], { cwd: directory, windowsHide: true, timeout: 5000 }, (error, stdout) => {
    if (error) return resolve([]);
    const changes = stdout
      .split("\n")
      .filter(Boolean)
      .slice(0, CHANGES)
      .map((line) => {
        const code = line.slice(0, 2);
        const status = code.includes("?") ? "new" : code.includes("A") ? "add" : code.includes("D") ? "del" : code.includes("R") ? "ren" : "mod";
        return { status, path: line.slice(3).replace(/^.* -> /, "").replaceAll('"', "") };
      });
    resolve(changes);
  });
  return promise;
}
