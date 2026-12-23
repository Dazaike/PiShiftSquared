/**
 * A session's subagents, read from the transcripts omp saves beside the session's own:
 * `<session>/<Name>.jsonl`, and theirs in `<session>/<Name>/<Name.Child>.jsonl`.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Job } from "./wire";

export interface Agent {
  name: string;
  /** `running` while its job does, else `parked`; a live omp's registry says more. */
  status: string;
  /** Which of omp's agent kinds it is: `task`, `scout`, `sonic`, ... */
  type?: string;
  model?: string;
  thinking?: string;
  /** Whether omp chose `thinking` itself, for the task at hand. */
  auto?: boolean;
  cost: number;
  requests: number;
  /** Input, output and cache writes over its turns, as omp's Agent Hub counts them. */
  tokens: number;
  started: number;
  updated: number;
  /** Its transcript; none for one just spawned. */
  path?: string;
}

interface Entry {
  type?: string;
  timestamp?: string;
  task?: string;
  resolvedModel?: string;
  /** The kind, in `session_init`. */
  agent?: string;
  thinkingLevel?: string;
  /** The setting behind `thinkingLevel`: `auto`, or the level itself. */
  configured?: string;
  message?: {
    role?: string;
    content?: string | { type: string }[];
    model?: string;
    stopReason?: string;
    usage?: { input?: number; output?: number; cacheWrite?: number; totalTokens?: number; cost?: { total?: number } };
  };
}

/** Parsed transcripts, reread only once their file changes. */
const cache = new Map<string, { stamp: string; agent: Agent }>();

function parse(name: string, path: string, text: string, updated: number): Agent | undefined {
  const agent: Agent = { name, path, status: "parked", cost: 0, requests: 0, tokens: 0, started: 0, updated };
  let isAgent = false;
  for (const line of text.split("\n")) {
    if (!line) continue;
    let entry: Entry;
    try {
      entry = JSON.parse(line) as Entry;
    } catch {
      // A half-written last line while omp appends.
      continue;
    }
    if (entry.type === "session") agent.started = entry.timestamp ? Date.parse(entry.timestamp) : 0;
    else if (entry.type === "session_init") {
      isAgent = true;
      agent.model = entry.resolvedModel;
      agent.type = entry.agent;
    } else if (entry.type === "thinking_level_change") {
      agent.thinking = entry.thinkingLevel;
      agent.auto = entry.configured === "auto";
    } else if (entry.type === "message" && entry.message?.role === "assistant") {
      const message = entry.message;
      agent.requests++;
      const usage = message.usage;
      agent.tokens += (usage?.input ?? 0) + (usage?.output ?? 0) + (usage?.cacheWrite ?? 0) || (usage?.totalTokens ?? 0);
      agent.cost += message.usage?.cost?.total ?? 0;
      agent.model = message.model ?? agent.model;
    }
  }
  return isAgent ? agent : undefined;
}

function scan(folder: string, out: Agent[]): void {
  let entries;
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    // `__*` files are omp's own (advisors), not agents to talk to.
    if (!entry.isFile() || !entry.name.endsWith(".jsonl") || entry.name.startsWith("__")) continue;
    const path = join(folder, entry.name);
    const name = entry.name.slice(0, -".jsonl".length);
    const stat = statSync(path);
    const stamp = `${stat.mtimeMs}:${stat.size}`;
    let cached = cache.get(path);
    if (cached?.stamp !== stamp) {
      const agent = parse(name, path, readFileSync(path, "utf8"), Math.round(stat.mtimeMs));
      if (!agent) continue;
      cached = { stamp, agent };
      cache.set(path, cached);
    }
    out.push(cached.agent);
    const children = join(folder, name);
    if (existsSync(children)) scan(children, out);
  }
}

/** The agents of the session saved at `transcript`, newest first; a running job marks its agent. */
export function readAgents(transcript: string | null | undefined, jobs: readonly Job[]): Agent[] {
  const found: Agent[] = [];
  if (transcript) scan(transcript.replace(/\.jsonl$/, ""), found);
  const running = new Map(jobs.filter((job) => job.type === "task" && job.status === "running").map((job) => [job.id, job]));
  const agents = found.map((agent) => (running.delete(agent.name) ? { ...agent, status: "running" } : agent));
  // Just spawned: a job already, no transcript yet.
  for (const job of running.values()) {
    agents.push({
      name: job.id,
      status: "running",
      cost: 0,
      requests: 0,
      tokens: 0,
      started: job.startTime,
      updated: job.startTime,
    });
  }
  return agents.sort((a, b) => b.started - a.started);
}
