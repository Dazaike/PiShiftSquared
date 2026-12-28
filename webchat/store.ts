/**
 * Sessions and their messages. Every change is an event passed to `publish`, which folds it into
 * the message store (same projection rules as OpenCode's client) and broadcasts it, so GET
 * responses and the live stream always agree.
 */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { loadRecentChats } from "../src/main/omp-data";
import { resolveTranscript } from "../src/main/transcript";
import type { CustomModelConfig, RecentChatInfo } from "../src/shared/ipc";
import type { UsageTrackerSettings } from "../src/shared/usage-tracker";
import { markChanged } from "./changes";
import { readHistory, readSessionHeader } from "./history";
import { ascendingId, childSessionId, projectIdFor, sessionIdFor, uuidV7, uuidV7Ms } from "./ids";
import type {
  Job,
  Shell,
  AgentId,
  AssistantMessage,
  EventData,
  EventType,
  FormRecord,
  InboxItem,
  Message,
  ModelRef,
  Outcome,
  PermissionRequest,
  ReasoningPart,
  Review,
  SessionEvent,
  SessionInfo,
  TextPart,
  Tokens,
  ToolPart,
  WireEvent,
} from "./wire";

export const DEFAULT_STATE_FILE = join(homedir(), ".omp", "PiShiftSquared", "state.json");
const SESSIONS_DIR = join(homedir(), ".omp", "agent", "sessions");
const DISK_TTL_MS = 5000;
const LIST_LIMIT = 500;
export const VERSION = "2.6.6";

const EPHEMERAL: Partial<Record<EventType, true>> = {
  "session.text.delta": true,
  "session.reasoning.delta": true,
  "session.tool.progress": true,
  "session.usage.updated": true,
  "permission.asked": true,
  "permission.replied": true,
  "form.created": true,
  "form.replied": true,
  "form.cancelled": true,
  "session.terminal.updated": true,
  "session.prediction": true,
  "session.preview": true,
};

export interface SessionRecord {
  id: string;
  /** omp's session ID, which can change under the same OpenCode ID. */
  ompId: string;
  directory: string;
  title?: string;
  created: number;
  updated: number;
  agent?: AgentId;
  model?: ModelRef;
  busy?: number;
  idle?: number;
  outcome?: Outcome;
  running: boolean;
  /** Its omp runs as administrator; forgotten when the bridge stops. */
  elevated?: boolean;
  /** Its omp's background jobs and subagents, as last reported; none once that omp is gone. */
  jobs?: Job[];
  /** Output of its omp's shell commands by job ID, newest last. */
  shells?: Map<string, Shell>;
  /** Plans its omp has put up for approval: file name to path. */
  plans?: Map<string, string>;
  /** The message a staged undo starts at; it and what follows are hidden. Set by `load`. */
  revert?: string;
  /** omp's timestamp of each prompt sent from here, to find it again; null for one omp never kept. */
  ompTimes?: Map<string, number | null>;
  /** Null until read from disk; after that the store is authoritative. */
  messages: Message[] | null;
  inbox: InboxItem[];
  permissions: Map<string, PermissionRequest>;
  forms: Map<string, FormRecord>;
  seq: number;
  /** Last timestamp handed out; see `tick`. */
  clock: number;
  /** A subagent's chat: the chat it was spawned from, its agent name and its transcript. */
  parent?: string;
  agentName?: string;
  transcript?: string;
  /** `session.created` has gone out for it. */
  announced?: boolean;
  /** A subagent's state as omp's registry has it (`running`, `idle`, `parked`, `aborted`), while its omp runs. */
  agentStatus?: string;
}

export interface ProjectMeta {
  name?: string;
  icon?: { color?: string; override?: string };
}

interface State {
  token: string;
  sessions: Record<string, string>;
  hidden: string[];
  archived: Record<string, number>;
  meta: Record<string, { agent?: AgentId; model?: ModelRef }>;
  /** Folders removed from Recent Folders here, as `folderKey`s. */
  hiddenFolders?: string[];
  /** Folders opened as projects here, by path, with when. */
  openedFolders?: Record<string, number>;
  /** The model switcher list and usage strip settings, once edited here. */
  models?: CustomModelConfig[];
  usage?: UsageTrackerSettings;
  /** Subagent chats by ID; `root` is the chat whose omp runs them. */
  children?: Record<string, { root: string; name: string; transcript?: string }>;
  /** Chats with a staged undo, which have to be read to say so. */
  reverted?: string[];
  /** Changes kept or undone, by chat and `changeKey`. */
  reviewed?: Record<string, Record<string, Review>>;
}

function readState(path: string): State {
  let stored: Partial<State> = {};
  try {
    stored = JSON.parse(readFileSync(path, "utf8")) as Partial<State>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return {
    token: stored.token ?? randomBytes(16).toString("hex"),
    sessions: stored.sessions ?? {},
    hidden: stored.hidden ?? [],
    archived: stored.archived ?? {},
    meta: stored.meta ?? {},
    hiddenFolders: stored.hiddenFolders,
    openedFolders: stored.openedFolders,
    children: stored.children,
    reverted: stored.reverted,
    reviewed: stored.reviewed,
    models: stored.models,
    usage: stored.usage,
  };
}

/** Folders compare as Windows does: by path, whatever its case or slashes. */
export function folderKey(directory: string): string {
  return directory.replace(/[\\/]+$/, "").replaceAll("\\", "/").toLowerCase();
}

/** A subagent call that has returned but still shows as running, so it can end once more. */
const spawning = (state: ToolPart["state"]): state is Extract<ToolPart["state"], { status: "completed" }> =>
  state.status === "completed" && state.metadata?.status === "running";

export class Store {
  private readonly state: State;
  private readonly records = new Map<string, SessionRecord>();
  private readonly projectsFile: string;
  private projectMetas?: Record<string, ProjectMeta>;
  private readonly listeners = new Set<(event: WireEvent) => void>();
  /** omp ID -> OpenCode ID for sessions whose ID is not derived from the omp ID. */
  private readonly aliases = new Map<string, string>();
  private readonly diskIds = new Map<string, string>();
  private scannedAt = 0;
  private chats: RecentChatInfo[] = [];
  private chatsAt = 0;

  constructor(private readonly stateFile: string) {
    this.projectsFile = join(dirname(stateFile), "projects.json");
    this.state = readState(stateFile);
    for (const [sessionID, ompId] of Object.entries(this.state.sessions)) this.aliases.set(ompId, sessionID);
    this.save();
  }

  get token(): string {
    return this.state.token;
  }

  private save(): void {
    mkdirSync(dirname(this.stateFile), { recursive: true });
    const temporary = `${this.stateFile}.tmp`;
    writeFileSync(temporary, JSON.stringify(this.state, null, 2));
    renameSync(temporary, this.stateFile);
  }

  models(): CustomModelConfig[] | undefined {
    return this.state.models;
  }

  setModels(models: CustomModelConfig[]): void {
    this.state.models = models;
    this.save();
  }

  /** Names, colours and pictures given to projects here, by project ID. */
  projects(): Record<string, ProjectMeta> {
    if (!this.projectMetas) {
      try {
        this.projectMetas = JSON.parse(readFileSync(this.projectsFile, "utf8")) as Record<string, ProjectMeta>;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        this.projectMetas = {};
      }
    }
    return this.projectMetas;
  }

  /** Kept apart from the state file, which is rewritten often and would carry the pictures with it. */
  setProject(id: string, meta: ProjectMeta): void {
    const all = { ...this.projects(), [id]: meta };
    const temporary = `${this.projectsFile}.tmp`;
    writeFileSync(temporary, JSON.stringify(all, null, 2));
    renameSync(temporary, this.projectsFile);
    this.projectMetas = all;
  }

  usage(): UsageTrackerSettings | undefined {
    return this.state.usage;
  }

  setUsage(settings: UsageTrackerSettings): void {
    this.state.usage = settings;
    this.save();
  }

  subscribe(listener: (event: WireEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private blank(id: string, ompId: string, directory: string, created: number, updated: number): SessionRecord {
    const record: SessionRecord = {
      id,
      ompId,
      directory,
      created,
      updated,
      ...this.state.meta[id],
      running: false,
      messages: null,
      inbox: [],
      permissions: new Map(),
      forms: new Map(),
      seq: 0,
      clock: 0,
    };
    this.records.set(id, record);
    return record;
  }

  hiddenFolders(): Set<string> {
    return new Set(this.state.hiddenFolders);
  }

  openedFolders(): Record<string, number> {
    return this.state.openedFolders ?? {};
  }

  openFolder(directory: string): void {
    (this.state.openedFolders ??= {})[directory] = Date.now();
    this.state.hiddenFolders = this.state.hiddenFolders?.filter((key) => key !== folderKey(directory));
    this.save();
  }

  hideFolders(directories: string[]): void {
    this.state.hiddenFolders = [...new Set([...(this.state.hiddenFolders ?? []), ...directories.map(folderKey)])];
    this.save();
  }

  create(id: string, directory: string, agent?: AgentId, model?: ModelRef): SessionRecord {
    const existing = this.find(id);
    if (existing) return existing;
    // Working in a removed folder brings it back.
    this.state.hiddenFolders = this.state.hiddenFolders?.filter((key) => key !== folderKey(directory));
    const ompId = this.state.sessions[id] ?? uuidV7();
    const now = Date.now();
    this.state.sessions[id] = ompId;
    this.aliases.set(ompId, id);
    this.state.hidden = this.state.hidden.filter((hidden) => hidden !== id);
    if (agent || model) this.state.meta[id] = { agent, model };
    this.save();
    const record = this.blank(id, ompId, directory, now, now);
    record.messages = [];
    return record;
  }

  /** The chat of `root`'s subagent `name`; omp names a nested one `Parent.Child`. */
  child(root: SessionRecord, name: string, transcript?: string): SessionRecord {
    const id = childSessionId(root.id, name);
    const children = (this.state.children ??= {});
    const saved = children[id];
    const path = transcript ?? saved?.transcript;
    if (!saved || saved.transcript !== path) {
      children[id] = { root: root.id, name, transcript: path };
      this.save();
    }
    let record = this.records.get(id);
    if (!record) {
      const stat = path && existsSync(path) ? statSync(path) : undefined;
      const created = stat ? Math.round(stat.birthtimeMs) : Date.now();
      record = this.blank(id, "", root.directory, created, stat ? Math.round(stat.mtimeMs) : created);
      const dot = name.lastIndexOf(".");
      record.parent = dot < 0 ? root.id : childSessionId(root.id, name.slice(0, dot));
      record.agentName = name;
      record.title = name;
    }
    record.transcript = path;
    return record;
  }

  /** The chat whose omp runs `record`: itself unless it is a subagent's. */
  root(record: SessionRecord): SessionRecord {
    const saved = this.state.children?.[record.id];
    return (saved && this.find(saved.root)) || record;
  }

  /** The subagent chats `record` spawned itself. */
  childrenOf(record: SessionRecord): SessionRecord[] {
    const root = this.root(record).id;
    return Object.entries(this.state.children ?? {})
      .flatMap(([id, saved]) => (saved.root === root ? (this.find(id) ?? []) : []))
      .filter((child) => child.parent === record.id);
  }

  /** Every subagent chat under the chat `record`, however deep; none for a subagent's own. */
  subagents(record: SessionRecord): SessionRecord[] {
    if (record.parent) return [];
    return Object.entries(this.state.children ?? {}).flatMap(([id, saved]) =>
      saved.root === record.id ? (this.find(id) ?? []) : [],
    );
  }

  /** What was said of a chat's changes, by `changeKey`. */
  reviewed(sessionID: string): Readonly<Record<string, Review>> {
    return this.state.reviewed?.[sessionID] ?? {};
  }

  /** Forget what was said of changes made anew. */
  unreview(sessionID: string, keys: string[]): void {
    const chat = this.state.reviewed?.[sessionID];
    if (!chat) return;
    const known = keys.filter((key) => key in chat);
    if (!known.length) return;
    for (const key of known) delete chat[key];
    this.save();
  }

  setReviewed(sessionID: string, key: string, review: Review): void {
    const chats = (this.state.reviewed ??= {});
    (chats[sessionID] ??= {})[key] = review;
    this.save();
  }

  /** Tell clients about a subagent's chat, once. */
  announce(record: SessionRecord): void {
    if (record.announced) return;
    record.announced = true;
    this.publish("session.created", {
      sessionID: record.id,
      parentID: record.parent,
      projectID: projectIdFor(record.directory),
      location: { directory: record.directory },
      slug: record.id,
      version: VERSION,
      title: record.title,
      agent: "build",
      model: record.model,
    });
  }

  find(id: string): SessionRecord | undefined {
    const known = this.records.get(id);
    if (known || this.state.hidden.includes(id)) return known;
    const child = this.state.children?.[id];
    if (child) {
      const root = this.find(child.root);
      return root && this.child(root, child.name, child.transcript);
    }
    const ompId = this.state.sessions[id] ?? this.lookupDisk(id);
    if (!ompId) return undefined;
    const path = resolveTranscript(ompId, null);
    if (!path) return undefined;
    const header = readSessionHeader(path);
    if (!header.cwd) return undefined;
    const stat = statSync(path);
    const record = this.blank(id, ompId, header.cwd, uuidV7Ms(ompId) || Math.round(stat.birthtimeMs), Math.round(stat.mtimeMs));
    record.title = header.title;
    return record;
  }

  private lookupDisk(id: string): string | undefined {
    const hit = this.diskIds.get(id);
    if (hit || Date.now() - this.scannedAt < DISK_TTL_MS) return hit;
    this.scannedAt = Date.now();
    let folders: string[];
    try {
      folders = readdirSync(SESSIONS_DIR);
    } catch {
      return undefined;
    }
    for (const folder of folders) {
      let files: string[];
      try {
        files = readdirSync(join(SESSIONS_DIR, folder));
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.endsWith(".jsonl")) continue;
        const ompId = file.slice(file.lastIndexOf("_") + 1, -".jsonl".length);
        this.diskIds.set(sessionIdFor(ompId), ompId);
      }
    }
    return this.diskIds.get(id);
  }

  /** Every visible session: recent ones on disk plus those only in memory. */
  list(): SessionRecord[] {
    if (Date.now() - this.chatsAt > DISK_TTL_MS) {
      this.chats = loadRecentChats(undefined, LIST_LIMIT);
      this.chatsAt = Date.now();
    }
    for (const chat of this.chats) {
      const id = this.aliases.get(chat.id) ?? sessionIdFor(chat.id);
      if (this.state.hidden.includes(id)) continue;
      const title = chat.title === "Untitled Session" ? undefined : chat.title;
      const mtime = Math.round(chat.mtime);
      let record = this.records.get(id);
      if (!record) {
        record = this.blank(id, this.state.sessions[id] ?? chat.id, chat.cwd, uuidV7Ms(chat.id) || mtime, mtime);
        record.title = title;
      } else if (record.ompId === chat.id && record.messages === null) {
        record.title = title;
        record.updated = mtime;
      }
    }
    return [...this.records.values()].filter((record) => !record.parent && !this.state.hidden.includes(record.id));
  }

  /** What each chat has running: its subagents at any depth, and its background jobs besides them. */
  runningCounts(): Record<string, { agents: number; jobs: number }> {
    const counts: Record<string, { agents: number; jobs: number }> = {};
    for (const record of this.records.values()) {
      const agents = record.parent && (record.running || record.agentStatus === "running") ? 1 : 0;
      const jobs = record.parent ? 0 : (record.jobs?.filter((job) => job.status === "running" && job.type !== "task").length ?? 0);
      if (!agents && !jobs) continue;
      const count = (counts[this.root(record).id] ??= { agents: 0, jobs: 0 });
      count.agents += agents;
      count.jobs += jobs;
    }
    return counts;
  }

  /** Every session's jobs, newest first. */
  jobs(): (Job & { sessionID: string; sessionTitle: string; directory: string })[] {
    return [...this.records.values()]
      .flatMap((record) =>
        (record.jobs ?? []).map((job) => ({ ...job, sessionID: record.id, sessionTitle: record.title ?? "Untitled Session", directory: record.directory })),
      )
      .sort((a, b) => b.startTime - a.startTime);
  }

  elevated(): string[] {
    return [...this.records.values()].filter((record) => record.elevated).map((record) => record.id);
  }

  running(): SessionRecord[] {
    return [...this.records.values()].filter((record) => record.running);
  }

  byOmpId(ompId: string): SessionRecord | undefined {
    for (const record of this.records.values()) if (record.ompId === ompId) return record;
    return undefined;
  }

  load(record: SessionRecord): Message[] {
    if (record.messages) return record.messages;
    const path = record.parent ? record.transcript : resolveTranscript(record.ompId, record.directory);
    const history = path
      ? readHistory(path, record.directory, record.parent !== undefined)
      : { messages: [], model: undefined };
    record.model ??= history.model;
    record.messages = history.messages;
    record.revert = history.revert;
    markChanged(this, record);
    return record.messages;
  }

  /** Forget cached messages: something else is about to write this session. */
  unload(record: SessionRecord): void {
    record.messages = null;
    record.revert = undefined;
    record.model = this.state.meta[record.id]?.model;
    this.chatsAt = 0;
  }

  setOmpId(record: SessionRecord, ompId: string): void {
    this.aliases.delete(record.ompId);
    record.ompId = ompId;
    this.aliases.set(ompId, record.id);
    this.state.sessions[record.id] = ompId;
    this.save();
  }

  /** The chat as it stands: without what a staged undo hides. */
  visible(record: SessionRecord): Message[] {
    const messages = this.load(record);
    if (!record.revert) return messages;
    const end = messages.findIndex((message) => message.id === record.revert);
    return end < 0 ? messages : messages.slice(0, end);
  }

  private setRevert(record: SessionRecord, messageID: string | undefined): void {
    record.revert = messageID;
    const others = (this.state.reverted ?? []).filter((id) => id !== record.id);
    this.state.reverted = messageID ? [...others, record.id] : others;
    this.save();
  }

  /** Remember the create-time agent and model of a session omp has not saved yet. */
  saveMeta(record: SessionRecord): void {
    if (!this.state.meta[record.id]) return;
    this.state.meta[record.id] = { agent: record.agent, model: record.model };
    this.save();
  }

  archivedAt(record: SessionRecord): number | undefined {
    return this.state.archived[record.id];
  }

  totals(record: SessionRecord): { cost: number; tokens: Tokens } {
    let cost = 0;
    const tokens: Tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
    for (const message of record.messages ?? []) {
      if (message.type !== "assistant") continue;
      cost += message.cost ?? 0;
      if (!message.tokens) continue;
      tokens.input += message.tokens.input;
      tokens.output += message.tokens.output;
      tokens.reasoning += message.tokens.reasoning;
      tokens.cache.read += message.tokens.cache.read;
      tokens.cache.write += message.tokens.cache.write;
    }
    return { cost, tokens };
  }

  info(record: SessionRecord): SessionInfo {
    if (!record.messages && this.state.reverted?.includes(record.id)) this.load(record);
    return {
      id: record.id,
      projectID: projectIdFor(record.directory),
      parentID: record.parent,
      title: record.title?.split("\n")[0]!.slice(0, 100),
      ...this.totals(record),
      time: {
        created: record.created,
        updated: record.updated,
        busy: record.busy,
        idle: record.idle,
        archived: this.state.archived[record.id],
      },
      location: { directory: record.directory },
      agent: record.agent,
      model: record.model,
      outcome: record.outcome,
      revert: record.revert ? { messageID: record.revert } : undefined,
    };
  }

  /**
   * The UI orders messages by (creation time, ID), and prompt IDs are minted by the browser, so
   * timestamps within a session must never tie.
   */
  tick(record: SessionRecord): number {
    record.clock = Math.max(Date.now(), record.clock + 1);
    return record.clock;
  }

  /** `at` back-dates an event to when what it reports began. */
  publish<K extends EventType>(type: K, data: EventData[K], at?: number): void {
    const event = { type, data } as SessionEvent;
    const sessionID = event.type === "form.created" ? event.data.form.sessionID : event.data.sessionID;
    const record = this.records.get(sessionID);
    if (!record) return;
    this.load(record);
    const wire: WireEvent = {
      ...event,
      id: ascendingId("evt"),
      created: at ?? this.tick(record),
      location: { directory: record.directory },
    };
    if (!EPHEMERAL[type]) {
      wire.durable = {
        aggregateID: sessionID,
        seq: record.seq++,
        version: type === "session.tool.success" || type === "session.tool.failed" || type === "session.deleted" ? 2 : 1,
      };
    }
    this.reduce(record, wire);
    for (const listener of this.listeners) listener(wire);
  }

  private reduce(record: SessionRecord, event: WireEvent): void {
    const messages = record.messages!;
    const time = { created: event.created };
    const fromEvent = event.id.replace(/^evt_/, "msg_");

    switch (event.type) {
      case "session.renamed":
        record.title = event.data.title;
        return;
      case "session.revert.staged":
        this.setRevert(record, event.data.revert.messageID);
        return;
      case "session.revert.cleared":
        this.setRevert(record, undefined);
        return;
      case "session.revert.committed": {
        const at = messages.findIndex((message) => message.id === event.data.to);
        if (at >= 0) messages.splice(at);
        this.setRevert(record, undefined);
        return;
      }
      case "session.deleted":
        // Its subagents' chats go with it.
        this.state.hidden.push(
          record.id,
          ...Object.entries(this.state.children ?? {})
            .filter(([, child]) => child.root === record.id)
            .map(([id]) => id),
        );
        this.save();
        return;
      case "session.archived":
        this.state.archived[record.id] = event.created;
        this.save();
        return;
      case "session.unarchived":
        delete this.state.archived[record.id];
        this.save();
        return;
      case "session.agent.selected":
        record.agent = event.data.agent;
        this.saveMeta(record);
        messages.push({
          id: fromEvent,
          type: "agent-switched",
          time,
          agent: event.data.agent,
          previous: event.data.previous,
        });
        return;
      case "session.model.selected":
        record.model = event.data.model;
        this.saveMeta(record);
        messages.push({
          id: fromEvent,
          type: "model-switched",
          time,
          model: event.data.model,
          previous: event.data.previous,
        });
        return;
      case "session.inbox.enqueued":
        record.updated = event.created;
        record.inbox.push({ id: event.data.inboxID, sessionID: record.id, time, ...event.data.item });
        return;
      case "session.inbox.delivered": {
        const index = record.inbox.findIndex((item) => item.id === event.data.inboxID);
        if (index < 0) return;
        const [item] = record.inbox.splice(index, 1);
        record.updated = event.created;
        messages.push({ id: item!.id, type: "user", time, ...item!.payload });
        return;
      }
      case "session.inbox.cancelled":
        record.inbox = record.inbox.filter((item) => item.id !== event.data.inboxID);
        return;
      case "session.inbox.delivery.changed": {
        const item = record.inbox.find((entry) => entry.id === event.data.inboxID);
        if (item) item.delivery = event.data.delivery;
        return;
      }
      case "session.execution.started":
        record.running = true;
        record.busy = event.created;
        return;
      case "session.execution.succeeded":
        this.settle(record, fromEvent, event.created, "succeeded");
        return;
      case "session.execution.failed":
        this.settle(record, fromEvent, event.created, "failed", event.data.error);
        return;
      case "session.execution.interrupted":
        // A shutdown leaves the turn open: the resumed execution continues it.
        if (event.data.reason === "shutdown") record.running = false;
        else this.settle(record, fromEvent, event.created, "interrupted");
        return;
      case "session.step.started": {
        const open = messages.findLast((message) => message.type === "assistant" && !message.time.completed);
        if (open?.type === "assistant") open.time.completed = event.created;
        messages.push({
          id: event.data.assistantMessageID,
          type: "assistant",
          agent: event.data.agent,
          model: event.data.model,
          content: [],
          time: { created: event.data.started },
        });
        return;
      }
      case "session.compaction.started":
        messages.push({
          id: event.data.inputID ?? fromEvent,
          type: "compaction",
          time,
          status: "running",
          reason: event.data.reason,
          summary: "",
        });
        return;
      case "session.compaction.ended":
      case "session.compaction.failed": {
        const running = messages.findLast((message) => message.type === "compaction" && message.status === "running");
        if (running?.type !== "compaction") return;
        if (event.type === "session.compaction.ended") {
          running.status = "completed";
          running.summary = event.data.text;
          running.context = event.data.context;
        } else {
          running.status = "failed";
          running.error = event.data.error;
          delete running.summary;
        }
        return;
      }
      case "session.shell.started":
        messages.push({
          id: fromEvent,
          type: "shell",
          time,
          shellID: event.data.shell.id,
          command: event.data.shell.command,
          status: event.data.shell.status,
        });
        return;
      case "session.shell.ended": {
        const shell = messages.findLast((message) => message.type === "shell" && message.shellID === event.data.shell.id);
        if (shell?.type !== "shell") return;
        shell.status = event.data.shell.status;
        shell.exit = event.data.shell.exit;
        shell.output = event.data.output;
        shell.time.completed = event.created;
        return;
      }
      case "permission.asked":
        record.permissions.set(event.data.id, event.data);
        return;
      case "permission.replied":
        record.permissions.delete(event.data.requestID);
        return;
      case "form.created":
        record.forms.set(event.data.form.id, { form: event.data.form, state: { status: "pending" } });
        return;
      case "form.replied": {
        const form = record.forms.get(event.data.id);
        if (form) form.state = { status: "answered", answer: event.data.answer };
        return;
      }
      case "form.cancelled": {
        const form = record.forms.get(event.data.id);
        if (form) form.state = { status: "cancelled" };
        return;
      }
      case "session.created":
      case "session.usage.updated":
        return;
      default:
        this.reduceStep(messages, event);
    }
  }

  private settle(
    record: SessionRecord,
    messageID: string,
    at: number,
    outcome: Outcome,
    error?: EventData["session.execution.failed"]["error"],
  ): void {
    record.running = false;
    record.idle = at;
    record.updated = at;
    record.outcome = outcome;
    const messages = record.messages!;
    const last = messages.findLast((message) => message.type === "assistant");
    if (last?.type === "assistant") delete last.retry;
    messages.push({ id: messageID, type: "idle", time: { created: at }, outcome, error });
  }

  /** Events that edit one assistant message. */
  private reduceStep(messages: Message[], event: WireEvent): void {
    if (!("assistantMessageID" in event.data)) return;
    const id = event.data.assistantMessageID;
    const assistant = messages.findLast((message) => message.id === id) as AssistantMessage | undefined;
    if (!assistant) return;
    const at = event.created;
    const text = (type: "text" | "reasoning", ordinal: number): TextPart | ReasoningPart | undefined =>
      assistant.content.filter((part): part is TextPart | ReasoningPart => part.type === type)[ordinal];
    const tool = (callID: string): ToolPart | undefined =>
      assistant.content.find((part): part is ToolPart => part.type === "tool" && part.id === callID);

    switch (event.type) {
      case "session.step.first-token":
        assistant.time.firstToken = at;
        return;
      case "session.step.streamed":
        assistant.time.streamed = at;
        return;
      case "session.step.ended":
        assistant.time.completed = at;
        assistant.finish = event.data.finish;
        assistant.cost = event.data.cost;
        assistant.tokens = event.data.tokens;
        if (event.data.files) assistant.snapshot = { files: event.data.files };
        return;
      case "session.step.failed":
        assistant.time.completed = at;
        assistant.finish = "error";
        assistant.error = event.data.error;
        delete assistant.retry;
        if (event.data.tokens) {
          assistant.cost = event.data.cost;
          assistant.tokens = event.data.tokens;
        }
        return;
      case "session.retry.scheduled":
        assistant.retry = { attempt: event.data.attempt, at: event.data.at, error: event.data.error };
        return;
      case "session.text.started":
        assistant.content.push({ type: "text", text: "" });
        return;
      case "session.reasoning.started":
        assistant.content.push({ type: "reasoning", text: "", time: { created: at } });
        return;
      case "session.text.delta":
      case "session.reasoning.delta": {
        const part = text(event.type === "session.text.delta" ? "text" : "reasoning", event.data.ordinal);
        if (part) part.text += event.data.delta;
        return;
      }
      case "session.text.ended": {
        const part = text("text", event.data.ordinal);
        if (part) part.text = event.data.text;
        return;
      }
      case "session.reasoning.ended": {
        const part = text("reasoning", event.data.ordinal) as ReasoningPart | undefined;
        if (!part) return;
        part.text = event.data.text;
        part.time = { created: part.time?.created ?? at, completed: at };
        return;
      }
      case "session.tool.input.started":
        assistant.content.push({
          type: "tool",
          id: event.data.id,
          name: event.data.name,
          time: { created: at },
          state: { status: "streaming", input: "" },
        });
        return;
      case "session.tool.input.ended": {
        const part = tool(event.data.id);
        if (part?.state.status === "streaming") part.state.input = event.data.text;
        return;
      }
      case "session.tool.called": {
        const part = tool(event.data.id);
        if (!part) return;
        part.time.ran = at;
        part.executed = false;
        part.state = { status: "running", input: event.data.input, metadata: {} };
        return;
      }
      case "session.tool.progress": {
        const part = tool(event.data.id);
        if (part?.state.status === "running") part.state.metadata = event.data.metadata;
        return;
      }
      case "session.tool.success": {
        const part = tool(event.data.id);
        if (!part || (part.state.status !== "running" && !spawning(part.state))) return;
        part.state = {
          status: "completed",
          input: part.state.input,
          content: event.data.content,
          metadata: event.data.metadata,
        };
        part.time.completed = at;
        return;
      }
      case "session.tool.failed": {
        const part = tool(event.data.id);
        if (!part || (part.state.status !== "running" && part.state.status !== "streaming" && !spawning(part.state))) return;
        part.state = {
          status: "error",
          input: part.state.status === "streaming" ? {} : part.state.input,
          error: event.data.error,
          content: event.data.content,
          metadata: event.data.metadata,
        };
        part.time.completed = at;
        return;
      }
    }
  }
}
