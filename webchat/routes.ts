/** Every `/api/*` handler except the event stream. */

import { resolveTranscript } from "../src/main/transcript";
import { readAgents } from "./agents";
import { byFile, changeKey, runChanges, undoChange } from "./changes";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir, readdir, readFile, stat } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { formatProviderName, loadRecentFolders } from "../src/main/omp-data";
import { toModelInfo, type Catalog } from "./catalog";
import { contextRaw, contextUsage, type ContextRequest } from "./context";
import { readTodos } from "./history";
import { ascendingId, projectIdFor, sessionIdFor, uuidV7 } from "./ids";
import type { Live } from "./live";
import type { PromptInput } from "./pending";
import type { Processes } from "./processes";
import type { Remote } from "./remote";
import { mcpServers, plugins, setMcpEnabled, skills } from "./extensions";
import { changedFiles, homeStats } from "./home";
import { iconKey, Icons, parseModels, pishiftModels, pishiftSettings, resolveEntries } from "./picker";
import { folderKey, VERSION, type SessionRecord, type Store } from "./store";
import type { Updates } from "./updates";
import { Usage } from "./usage";
import type { AgentId, FileDiff, FormAnswer, Message, ModelRef, SessionInfo } from "./wire";

const CACHE_MS = 5000;
const MAX_FILE_BYTES = 128 << 20;
const FILE_CAP = 20_000;
const SKIPPED_FOLDERS: Partial<Record<string, true>> = { node_modules: true, ".git": true };

export interface RouteDeps {
  store: Store;
  catalog: Catalog;
  live: Live;
  processes: Processes;
  /** Stop everything the omps started, then the bridge. */
  shutdown: () => Promise<void>;
  cwd: string;
  /** omp executable and leading arguments. */
  command: string[];
  /** Base URLs the server answers on. */
  urls: () => string[];
  updates: Updates;
  remote: Remote;
}

export interface ApiRequest {
  params: string[];
  query: URLSearchParams;
  body: Record<string, unknown>;
  /** Asked by a paired device over the network. */
  device: boolean;
}

export interface Route {
  method: string;
  pattern: RegExp;
  /** Returns the JSON body, or undefined for 204. */
  handler: (request: ApiRequest) => unknown;
}

/** A handler result that is not JSON. */
export class Binary {
  constructor(
    readonly body: Buffer,
    readonly type: string,
  ) {}
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly tag: string,
    message: string,
  ) {
    super(message);
  }
}

const run = promisify(execFile);

/** Where a chat in no project runs; the app knows such a folder by this layout and a UUID name. */
const SCRATCH_DIR = join(tmpdir(), "opencode", "scratch");
const isScratch = (directory: string): boolean => folderKey(dirname(directory)) === folderKey(SCRATCH_DIR);
/** The desktop app's default folder, where nothing has picked one. */
export const NO_PROJECT_DIR = join(SCRATCH_DIR, "00000000-0000-4000-8000-000000000000");
/** `C:`, `C:\` or `/`: the whole drive is inside it, so it is never a project or a recent folder. */
const isDriveRoot = (directory: string): boolean => /^(?:[a-z]:)?[\\/]*$/i.test(directory);

/** A project as the app lists it. */
type Project = Record<string, unknown> & { id: string };

interface FileEntry {
  path: string;
  type: "file" | "directory";
}

function deviceRefused(message: string): HttpError {
  return new HttpError(403, "ForbiddenError", message);
}

function invalid(message: string): HttpError {
  return new HttpError(400, "InvalidRequestError", message);
}

function stringField(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== "string") throw invalid(`"${key}" must be a string`);
  return value;
}

/** `path` resolved in `directory`, refused if it leads out of it. */
function within(directory: string, path: string): string {
  const full = resolve(directory, path);
  const inside = relative(directory, full);
  if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) throw invalid("Path is outside the directory");
  return full;
}

function modelRef(value: unknown): ModelRef | undefined {
  if (!value || typeof value !== "object" || !("id" in value) || !("providerID" in value)) return undefined;
  const { id, providerID } = value;
  if (typeof id !== "string" || typeof providerID !== "string") return undefined;
  const variant = "variant" in value && typeof value.variant === "string" ? value.variant : undefined;
  return { id, providerID, variant };
}

function agentId(value: unknown): AgentId | undefined {
  return value === "build" || value === "plan" ? value : undefined;
}

function encodeCursor(id: string, order: string, direction: string): string {
  return Buffer.from(JSON.stringify({ id, order, direction })).toString("base64url");
}

function messagePage(messages: Message[], query: URLSearchParams): { data: Message[]; cursor: object } {
  const encoded = query.get("cursor");
  let order = query.get("order") ?? "desc";
  let after: { id: string; direction: string } | undefined;
  if (encoded) {
    const bad = (): HttpError => new HttpError(400, "InvalidCursorError", "Invalid cursor");
    if (query.has("order")) throw new HttpError(400, "InvalidCursorError", "Cursor cannot be combined with order");
    let cursor: { id?: unknown; order?: unknown; direction?: unknown };
    try {
      cursor = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    } catch {
      throw bad();
    }
    if (typeof cursor.id !== "string" || (cursor.order !== "asc" && cursor.order !== "desc")) throw bad();
    if (cursor.direction !== "next" && cursor.direction !== "previous") throw bad();
    order = cursor.order;
    after = { id: cursor.id, direction: cursor.direction };
  }
  const limit = Math.min(200, Math.max(1, Number(query.get("limit")) || 50));
  const type = query.get("type");
  const sorted = messages
    .filter((message) => !type || message.type === type)
    .sort((a, b) => a.time.created - b.time.created || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (order !== "asc") sorted.reverse();

  let data: Message[];
  if (!after) data = sorted.slice(0, limit);
  else {
    const index = sorted.findIndex((message) => message.id === after.id);
    if (index < 0) data = [];
    else if (after.direction === "next") data = sorted.slice(index + 1, index + 1 + limit);
    else data = sorted.slice(Math.max(0, index - limit), index);
  }
  const cursor = data.length
    ? {
        previous: encodeCursor(data[0]!.id, order, "previous"),
        next: encodeCursor(data.at(-1)!.id, order, "next"),
      }
    : {};
  return { data, cursor };
}

async function listFiles(directory: string): Promise<string[]> {
  try {
    const { stdout } = await run("git", ["ls-files", "-co", "--exclude-standard", "-z"], {
      cwd: directory,
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    });
    return stdout.split("\0").filter(Boolean);
  } catch {
    // Not a repository: walk it, breadth first.
    const files: string[] = [];
    const folders = [""];
    for (let index = 0; index < folders.length && files.length < FILE_CAP; index++) {
      const folder = folders[index]!;
      const entries = await readdir(join(directory, folder), { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        const path = folder ? `${folder}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (!SKIPPED_FOLDERS[entry.name]) folders.push(path);
        } else files.push(path);
      }
    }
    return files.slice(0, FILE_CAP);
  }
}

export function createRoutes({ store, catalog, live, processes, shutdown, cwd, command, urls, updates, remote }: RouteDeps): Route[] {
  const directoryOf = (query: URLSearchParams): string => query.get("location[directory]") || cwd;
  const located = async (query: URLSearchParams, data: (directory: string) => unknown): Promise<unknown> => {
    const directory = directoryOf(query);
    return { location: { directory }, data: await data(directory) };
  };
  /** omp cannot start in a folder that no longer exists. */
  const ompDirectory = (directory: string): string => (existsSync(directory) ? directory : cwd);

  const icons = new Icons();
  const usage = new Usage(store, () => pishiftSettings().usageTracker);
  const image = async (url: string | undefined): Promise<Binary> => {
    const icon = await icons.get(url);
    if (!icon) throw new HttpError(404, "NotFoundError", "No such icon");
    return new Binary(icon.body, icon.type);
  };
  const switcherList = () => store.models() ?? pishiftModels();
  const switcher = async (): Promise<object> => ({
    data: resolveEntries(switcherList(), await catalog.models(cwd)),
  });

  const sessionRecord = (id: string): SessionRecord => {
    const record = store.find(id);
    if (!record) throw new HttpError(404, "SessionNotFoundError", `Session not found: ${id}`);
    return record;
  };
  const info = (record: SessionRecord): SessionInfo => store.info(record);
  const session = (id: string) => live.session(sessionRecord(id));
  /** For what a subagent's chat can't do. */
  const chat = (id: string) => {
    const record = sessionRecord(id);
    if (record.parent) throw invalid("Not available in a subagent");
    return live.main(record);
  };
  /** A session's subagents, read from its transcripts and jobs, each with the chat it is. */
  const subagents = (root: SessionRecord) =>
    readAgents(resolveTranscript(root.ompId, root.directory), root.jobs ?? []).map(({ path, ...agent }) => {
      const record = store.child(root, agent.name, path);
      store.load(record);
      return { agent, record };
    });

  let projects: { at: number; data: Project[] } | undefined;
  /** Folders chatted in or opened here, the latest first, with when. */
  const workedIn = (): [directory: string, at: number][] =>
    [
      ...store.list().map((record): [string, number] => [record.directory, record.updated]),
      ...Object.entries(store.openedFolders()),
    ].sort((a, b) => b[1] - a[1]);

  const listProjects = (): Project[] => {
    if (projects && Date.now() - projects.at < CACHE_MS) return projects.data;
    const seen = new Set<string>();
    const data: Project[] = [];
    const metas = store.projects();
    const worked = workedIn();
    const listed: [directory: string, active: number][] = [
      ...worked,
      ...[cwd, ...loadRecentFolders()].map((directory): [string, number] => [directory, 0]),
    ];
    for (const [directory, active] of listed) {
      const id = projectIdFor(directory);
      // A chat in no project is not a project of its own.
      if (seen.has(id) || isScratch(directory) || isDriveRoot(directory)) continue;
      seen.add(id);
      const stat = statSync(directory, { throwIfNoEntry: false });
      if (!stat?.isDirectory()) continue;
      data.push({
        id,
        canonical: directory,
        name: metas[id]?.name || basename(directory) || directory,
        icon: metas[id]?.icon,
        vcs: existsSync(join(directory, ".git")) ? "git" : undefined,
        time: { created: Math.round(stat.birthtimeMs), updated: Math.round(stat.mtimeMs), active },
        sandboxes: [],
      });
    }
    projects = { at: Date.now(), data };
    return data;
  };


  const files = new Map<string, { at: number; entries: Promise<FileEntry[]> }>();
  const fileEntries = (directory: string): Promise<FileEntry[]> => {
    const cached = files.get(directory);
    if (cached && Date.now() - cached.at < CACHE_MS) return cached.entries;
    const entries = listFiles(directory).then((paths) => {
      const folders = new Set<string>();
      for (const path of paths) {
        for (let folder = dirname(path); folder !== "." && !folders.has(folder); folder = dirname(folder)) {
          folders.add(folder);
        }
      }
      return [
        ...[...folders].map((path): FileEntry => ({ path: path.replaceAll("\\", "/"), type: "directory" })),
        ...paths.map((path): FileEntry => ({ path, type: "file" })),
      ];
    });
    files.set(directory, { at: Date.now(), entries });
    return entries;
  };

  /** PiShift's Recent Chats: one folder's, or every folder's. */
  const recentChats = (directory: string | null): object => {
    const key = directory ? folderKey(directory) : undefined;
    const data = store
      .list()
      // A new session nobody has typed in isn't a chat yet.
      .filter((record) => !store.archivedAt(record) && (record.title || record.running || record.messages?.length !== 0))
      .filter((record) => !key || folderKey(record.directory) === key)
      .sort((a, b) => b.updated - a.updated)
      .slice(0, 100)
      .map((record) => ({
        id: record.id,
        ompId: record.ompId,
        title: record.title ?? "Untitled Session",
        directory: record.directory,
        updated: record.updated,
      }));
    return { data };
  };

  /** PiShift's Recent Folders, most recently worked in first. */
  const recentFolders = (): string[] => {
    const persisted = pishiftSettings().recentFolders;
    const hidden = store.hiddenFolders();
    return loadRecentFolders([
      ...workedIn().map(([directory]) => directory),
      ...(Array.isArray(persisted) ? persisted.filter((folder): folder is string => typeof folder === "string") : []),
    ]).filter((folder) => !hidden.has(folderKey(folder)) && !isScratch(folder) && !isDriveRoot(folder));
  };


  const listSessions = (query: URLSearchParams): object => {
    const parent = query.get("parentID");
    if (parent && parent !== "null") {
      const record = store.find(parent);
      if (!record) return { data: [], cursor: {} };
      // Registers the ones on disk; omp may have reported others not saved yet.
      subagents(store.root(record));
      const data = store.childrenOf(record).map((child) => {
        store.load(child);
        return info(child);
      });
      return { data, cursor: {} };
    }
    const archived = query.get("archived");
    const search = query.get("search")?.toLowerCase();
    const directory = query.get("directory")?.toLowerCase();
    const project = query.get("project");
    const direction = query.get("order") === "asc" ? 1 : -1;
    const data = store
      .list()
      .filter((record) => {
        if (archived !== null && Boolean(store.archivedAt(record)) !== (archived === "true")) return false;
        if (search && !record.title?.toLowerCase().includes(search)) return false;
        if (directory && record.directory.toLowerCase() !== directory) return false;
        return !project || projectIdFor(record.directory) === project;
      })
      .sort((a, b) => direction * (a.updated - b.updated))
      .slice(0, Number(query.get("limit")) || 50)
      .map(info);
    return { data, cursor: {} };
  };

  const createSession = (body: Record<string, unknown>): object => {
    const id = typeof body.id === "string" ? body.id : sessionIdFor(uuidV7());
    if (!/^ses_[0-9A-Za-z]+$/.test(id)) throw invalid('"id" must be a session ID');
    const existing = store.find(id);
    if (existing) return { data: info(existing) };
    const location = body.location as { directory?: unknown } | undefined;
    const directory = typeof location?.directory === "string" ? location.directory : cwd;
    if (!existsSync(directory) || !statSync(directory).isDirectory()) throw invalid(`Not a directory: ${directory}`);
    const record = store.create(id, directory, agentId(body.agent), modelRef(body.model));
    store.publish("session.created", {
      sessionID: id,
      projectID: projectIdFor(directory),
      location: { directory },
      slug: id,
      version: VERSION,
      agent: record.agent,
      model: record.model,
    });
    return { data: info(record) };
  };

  const promptInput = (body: Record<string, unknown>): PromptInput => {
    const delivery = body.delivery === "queue" ? "queue" : "steer";
    return {
      id: typeof body.id === "string" ? body.id : undefined,
      text: stringField(body, "text"),
      files: Array.isArray(body.files) ? body.files.filter((file) => typeof file?.uri === "string") : undefined,
      agents: Array.isArray(body.agents) ? body.agents : undefined,
      skills: Array.isArray(body.skills) ? body.skills : undefined,
      metadata: body.metadata as Record<string, unknown> | undefined,
      delivery,
    };
  };

  /** The prompt and tools come from a sessionless omp, so looking never takes a session's lease. */
  const contextRequest = async (id: string, query: URLSearchParams): Promise<ContextRequest> => {
    const record = sessionRecord(id);
    const messages = store.visible(record);
    const directory = ompDirectory(record.directory);
    const state = await catalog.defaults(directory);
    const used = record.model ?? (state.model && { id: state.model.id, providerID: state.model.provider });
    const known = (await catalog.models(directory)).find(
      (model) => model.id === used?.id && model.provider === used.providerID,
    );
    return {
      sessionID: record.id,
      seq: record.seq,
      messages,
      state,
      model: used,
      limit: known?.contextWindow ?? 0,
      includeText: query.get("includeText") === "true",
    };
  };

  const pending = (record: SessionRecord) => ({
    permissions: [...record.permissions.values()],
    forms: [...record.forms.values()].filter((entry) => entry.state.status === "pending").map((entry) => entry.form),
  });

  /** A paired device may read an administrator chat and stop its turn, never have it do anything. */
  const keepFromDevices = (id: string): void => {
    const record = store.find(id);
    if (record && store.root(record).elevated) throw deviceRefused("This chat runs as administrator: only the computer itself may use it");
  };
  /** What a device may still ask of an administrator chat: none of it makes its omp do more. */
  const harmless = /\/(interrupt|view|background)$/;
  const route = (method: string, path: string, handler: Route["handler"]): Route => {
    // Drawing the terminal starts the chat's omp, so that read is guarded with the writes.
    const acts = path.startsWith("/api/session/:id") && (method !== "GET" || path.endsWith("/terminal")) && !harmless.test(path);
    return {
      method,
      // `:name` is one captured path segment, a trailing `*` the rest of the path.
      pattern: new RegExp(`^${path.replace(/:\w+/g, "([^/]+)").replace(/\*$/, "(.+)")}$`),
      handler: acts
        ? (request) => {
            if (request.device) keepFromDevices(request.params[0]!);
            return handler(request);
          }
        : handler,
    };
  };
  const empty = (path: string): Route => route("GET", path, ({ query }) => located(query, () => []));

  const updateState = async (): Promise<object> => ({ data: { ...(await updates.state()), running: store.running().length } });

  return [
    route("GET", "/api/info", () => ({
      version: VERSION,
      pid: process.pid,
      urls: urls(),
      paths: { tmp: tmpdir() },
      hostname: hostname(),
      capabilities: { persistentPty: false },
    })),
    // A folder of its own for a chat in no project.
    route("POST", "/api/experimental/location/scratch", async () => {
      const directory = join(SCRATCH_DIR, randomUUID());
      await mkdir(directory, { recursive: true });
      return { directory };
    }),
    route("GET", "/api/project", () => listProjects()),
    route("PATCH", "/api/project/:id", ({ params, body }) => {
      const id = params[0]!;
      if (!listProjects().some((project) => project.id === id)) throw new HttpError(404, "ProjectNotFoundError", `Project not found: ${id}`);
      const meta = { ...store.projects()[id] };
      if (typeof body.name === "string") meta.name = body.name.trim() || undefined;
      if (body.icon && typeof body.icon === "object") {
        const { color, override } = body.icon as Record<string, unknown>;
        meta.icon = {
          color: typeof color === "string" && color ? color : undefined,
          override: typeof override === "string" && override ? override : undefined,
        };
      }
      store.setProject(id, meta);
      projects = undefined;
      return { data: listProjects().find((project) => project.id === id) };
    }),
    route("GET", "/api/location", ({ query }) => {
      const asked = query.get("location[directory]");
      const directory = asked ? resolve(asked) : cwd;
      // Asking about a folder is how the app adds it as a project.
      if (asked && !isScratch(directory) && !isDriveRoot(directory) && statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
        store.openFolder(directory);
        projects = undefined;
      }
      return { directory, project: { id: projectIdFor(directory), directory, canonical: directory } };
    }),

    route("GET", "/api/session", ({ query }) => listSessions(query)),
    route("POST", "/api/session", ({ body }) => createSession(body)),
    route("GET", "/api/session/active", () => ({
      data: Object.fromEntries(store.running().map((record) => [record.id, { type: "running" }])),
    })),
    route("GET", "/api/session/:id", ({ params }) => {
      const record = sessionRecord(params[0]!);
      store.load(record);
      return { data: info(record) };
    }),
    route("PATCH", "/api/session/:id", async ({ params, body }) => {
      const record = sessionRecord(params[0]!);
      // An empty title asks for a generated one, which omp RPC cannot do.
      if (typeof body.title === "string" && body.title.trim()) {
        await chat(record.id).rename(body.title.trim());
      }
      if (typeof body.archived === "boolean") {
        store.publish(body.archived ? "session.archived" : "session.unarchived", { sessionID: record.id });
      }
    }),
    route("DELETE", "/api/session/:id", async ({ params }) => {
      const record = sessionRecord(params[0]!);
      await live.release(record.id);
      // Hidden only; omp's session file stays.
      store.publish("session.deleted", { sessionID: record.id });
    }),

    route("GET", "/api/session/:id/message", ({ params, query }) =>
      messagePage(store.load(sessionRecord(params[0]!)), query),
    ),
    route("GET", "/api/session/:id/message/:message", ({ params }) => {
      const data = store.load(sessionRecord(params[0]!)).find((message) => message.id === params[1]);
      if (!data) throw new HttpError(404, "MessageNotFoundError", `Message not found: ${params[1]}`);
      return { data };
    }),
    route("GET", "/api/session/:id/context", ({ params }) => {
      const messages = store.visible(sessionRecord(params[0]!));
      const compacted = messages.findLastIndex((message) => message.type === "compaction");
      return { data: messages.slice(Math.max(0, compacted)) };
    }),
    // With `from`, the run's card: each hunk apart. Without, the Review tab: what still stands, by file.
    route("GET", "/api/session/:id/diff", ({ params, query }) => {
      const record = sessionRecord(params[0]!);
      const from = query.get("from") ?? undefined;
      const said = store.reviewed(store.root(record).id);
      const hunks = runChanges(store, record, from);
      if (from) return { data: hunks.map((hunk) => ({ ...hunk, review: said[changeKey(hunk)] })) };
      return { data: byFile(hunks.filter((hunk) => said[changeKey(hunk)] !== "undone")) };
    }),
    route("POST", "/api/session/:id/changes", async ({ params, body }) => {
      const current = chat(params[0]!);
      const { record } = current;
      const action = stringField(body, "action");
      if (action !== "keep" && action !== "undo") throw invalid('"action" is "keep" or "undo"');
      const file = stringField(body, "file");
      const patch = stringField(body, "patch");
      const key = changeKey({ file, patch } as FileDiff);
      // Only what the chat's runs recorded: a client never says what to write.
      const messages = store.visible(record);
      const change = messages
        .filter((_, index) => !index || messages[index - 1]!.type === "idle")
        .flatMap((first) => runChanges(store, record, first.id))
        .find((hunk) => hunk.file === file && hunk.patch === patch);
      if (!change) throw new HttpError(404, "ChangeNotFoundError", "That change is no longer in this chat");
      if (action === "keep") {
        store.setReviewed(record.id, key, "kept");
        return { data: { review: "kept", told: false } };
      }
      if (record.running) throw new HttpError(409, "SessionBusyError", "Wait for the turn to finish");
      if (store.reviewed(record.id)[key] === "undone") return { data: { review: "undone", told: true } };
      try {
        await undoChange(record.directory, change);
      } catch (error) {
        throw new HttpError(409, "UndoError", error instanceof Error ? error.message : String(error));
      }
      store.setReviewed(record.id, key, "undone");
      let told = true;
      try {
        await current.note(
          `The user rejected one of your changes to ${file} and it has been undone on disk. Do not reapply it unless asked. The rejected change:\n\n${patch}`,
        );
      } catch (error) {
        console.warn(`Telling omp of an undone change failed: ${error instanceof Error ? error.message : String(error)}`);
        told = false;
      }
      return { data: { review: "undone", told } };
    }),
    route("GET", "/api/experimental/session/:id/context/usage", async ({ params, query }) =>
      contextUsage(await contextRequest(params[0]!, query)),
    ),
    route("GET", "/api/experimental/session/:id/context/raw", async ({ params, query }) =>
      contextRaw(await contextRequest(params[0]!, query)),
    ),

    // omp's to-do list, for the sidebar. A subagent's is read from its transcript.
    route("GET", "/api/session/:id/todo", async ({ params }) => {
      const record = sessionRecord(params[0]!);
      if (!record.parent) return { data: await live.main(record).todos() };
      return { data: record.transcript ? readTodos(record.transcript) : [] };
    }),

    // PiShift additions: recent chats and folders, the model switcher list and the usage strip.
    route("GET", "/api/recent/chats", ({ query }) => recentChats(query.get("directory"))),
    route("GET", "/api/jobs", () => ({ data: store.jobs() })),
    // One session's agent hub: its subagents, running or finished, and its other background jobs.
    route("GET", "/api/session/:id/agents", ({ params }) => {
      const root = store.root(sessionRecord(params[0]!));
      const jobs = root.jobs ?? [];
      return {
        data: {
          agents: subagents(root).map(({ agent, record }) => {
            store.announce(record);
            // A live omp reports the setting; under `auto` the transcript has the level picked.
            const chosen = record.model?.variant;
            const auto = agent.auto || chosen === "auto";
            return {
              ...agent,
              status: record.running || agent.status === "running" ? "running" : (record.agentStatus ?? "parked"),
              model: record.model?.id ?? agent.model?.split("/").pop()?.replace(/:[^:]+$/, ""),
              thinking: auto ? agent.thinking : (chosen ?? agent.thinking),
              sessionID: record.id,
            };
          }),
          jobs: [
            // A command the turn waits on is not a job yet, but it is running all the same.
            ...[...(root.shells ?? [])]
              .filter(([, shell]) => shell.foreground)
              .map(([id, shell]) => ({ id, type: "bash", status: "running", label: shell.command, command: shell.command, startTime: shell.startTime, output: shell.output, foreground: true })),
            ...jobs.filter((job) => job.type !== "task").map((job) => ({ ...job, output: root.shells?.get(job.id)?.output })),
          ],
        },
      };
    }),
    // Subagents and jobs running now, by chat, for the header's counts.
    route("GET", "/api/running", () => ({ data: store.runningCounts() })),
    // Every process the chats' omps have running, with omp's daemon beside them.
    route("GET", "/api/processes", async () => ({ data: await processes.list() })),
    route("POST", "/api/processes/stop", async ({ body }) => {
      const target = {
        pid: typeof body.pid === "number" ? body.pid : undefined,
        unit: typeof body.unit === "string" ? body.unit : undefined,
      };
      if (target.pid === undefined && target.unit === undefined) throw invalid('"pid" or "unit" is required');
      if (!(await processes.stop(target, live))) throw new HttpError(404, "NotFoundError", "Not a chat's process");
      return undefined;
    }),
    // Newer releases of the app and omp. An install is a job the app polls GET for.
    route("GET", "/api/updates", () => updateState()),
    route("POST", "/api/updates/:target", ({ params }) => {
      const target = params[0];
      if (target !== "app" && target !== "omp") throw new HttpError(404, "NotFoundError", `Nothing to update: ${target}`);
      if (!updates.start(target)) throw new HttpError(409, "ConflictError", "No update can start now");
      return updateState();
    }),
    // The app has closed: stop everything agents started, then exit.
    route("POST", "/api/shutdown", () => shutdown()),
    // Phone access; only this machine may call these (`http.ts`).
    route("GET", "/api/remote", async () => ({ data: await remote.status() })),
    route("PUT", "/api/remote", async ({ body }) => {
      if (typeof body.enabled !== "boolean") throw invalid('"enabled" must be true or false');
      return { data: await remote.setEnabled(body.enabled) };
    }),
    route("POST", "/api/remote/firewall", async () => ({ data: await remote.allowFirewall() })),
    route("DELETE", "/api/remote/device/:id", async ({ params }) => ({ data: await remote.revoke(params[0]!) })),
    route("POST", "/api/pair", () => ({ data: remote.pair() })),
    // The chat or subagent as omp's terminal draws it, at the Terminal panel's width: the parts changed since `since`.
    route("GET", "/api/session/:id/terminal", async ({ params, query }) => {
      const cols = Number(query.get("cols"));
      if (!Number.isInteger(cols) || cols < 20 || cols > 500) throw invalid('"cols" must be a width from 20 to 500');
      const record = sessionRecord(params[0]!);
      const current = live.main(store.root(record));
      try {
        const screen = await current.terminal(cols, record.parent ? record : undefined);
        return { data: screen.since(Number(query.get("since")) || 0) };
      } catch (error) {
        throw new HttpError(500, "TerminalError", error instanceof Error ? error.message : String(error));
      }
    }),
    // A plan put up for approval: the file omp named, or one saved with the chat.
    route("GET", "/api/session/:id/plan/:name", async ({ params }) => {
      const record = sessionRecord(params[0]!);
      const name = params[1]!;
      let path = record.plans?.get(name);
      if (!path) {
        if (!/^[A-Za-z0-9_-]+-plan\.md$/.test(name)) throw invalid("Not a plan file");
        const transcript = resolveTranscript(record.ompId, record.directory);
        if (transcript) path = join(transcript.replace(/\.jsonl$/, ""), "local", name);
      }
      const text = path ? await readFile(path, "utf8").catch(() => undefined) : undefined;
      if (text === undefined) throw new HttpError(404, "FileNotFoundError", `Plan not found: ${name}`);
      return { data: { text } };
    }),
    route("POST", "/api/jobs/cancel", async ({ body, device }) => {
      if (typeof body.sessionID !== "string" || typeof body.id !== "string") throw invalid('"sessionID" and "id" are required');
      if (device) keepFromDevices(body.sessionID);
      await session(body.sessionID).cancelJob(body.id);
      return undefined;
    }),
    route("GET", "/api/elevated", () => ({ data: store.elevated() })),
    route("POST", "/api/session/:id/restart", async ({ params, body, device }) => {
      const record = sessionRecord(params[0]!);
      if (record.parent) throw invalid("Not available in a subagent");
      const elevated = typeof body.elevated === "boolean" ? body.elevated : (record.elevated ?? false);
      if (elevated && device) throw deviceRefused("Only the computer itself may restart a chat as administrator");
      if (elevated && process.platform !== "win32") throw invalid("Restarting as administrator is Windows only");
      try {
        await live.restart(record, elevated);
      } catch (error) {
        throw new HttpError(500, "RestartError", error instanceof Error ? error.message : String(error));
      }
      return { data: { elevated: record.elevated ?? false } };
    }),
    route("GET", "/api/recent/folders", () => ({ data: recentFolders() })),
    route("POST", "/api/recent/folders/remove", ({ body }) => {
      if (typeof body.directory !== "string") throw invalid('"directory" must be a path');
      store.hideFolders([body.directory]);
      return { data: recentFolders() };
    }),
    route("POST", "/api/recent/folders/clear", () => {
      store.hideFolders(recentFolders());
      return { data: recentFolders() };
    }),
    route("GET", "/api/picker/models", () => switcher()),
    route("PUT", "/api/picker/models", ({ body }) => {
      const models = parseModels(body.models);
      if (!models) throw invalid('"models" must be a list of models with distinct IDs');
      store.setModels(models);
      return switcher();
    }),
    route("GET", "/api/picker/icon", ({ query }) =>
      image(switcherList().find((entry) => iconKey(entry) === query.get("key"))?.iconUrl),
    ),
    route("GET", "/api/usage", async () => ({ data: await usage.state() })),
    route("POST", "/api/usage/refresh", async () => ({ data: await usage.state(true) })),
    route("PUT", "/api/usage/settings", async ({ body }) => ({ data: await usage.save(body) })),
    route("GET", "/api/usage/icon", ({ query }) => image(usage.iconUrl(query.get("provider") ?? ""))),

    route("POST", "/api/session/:id/prompt", ({ params, body }) => ({
      data: session(params[0]!).prompt(promptInput(body)),
    })),
    route("POST", "/api/session/:id/command", ({ params, body }) => {
      const text = `/${stringField(body, "name")} ${typeof body.text === "string" ? body.text : ""}`.trim();
      session(params[0]!).prompt(promptInput({ ...body, text }));
    }),
    route("POST", "/api/session/:id/interrupt", async ({ params }) => ({
      interrupted: await session(params[0]!).interrupt(),
    })),
    route("POST", "/api/session/:id/model", async ({ params, body }) => {
      const model = modelRef(body.model);
      if (!model) throw invalid('"model" needs an id and a providerID');
      await session(params[0]!).setModel(model);
    }),
    route("POST", "/api/session/:id/agent", async ({ params, body }) => {
      const agent = agentId(body.agent);
      if (!agent) throw invalid(`Unknown agent: ${String(body.agent)}`);
      await session(params[0]!).setAgent(agent);
    }),
    route("POST", "/api/session/:id/shell", async ({ params, body }) => {
      await chat(params[0]!).shell(stringField(body, "command"));
    }),
    // `/btw`: a side question about the session, answered outside its transcript.
    route("POST", "/api/session/:id/generate", async ({ params, body }) => {
      const current = chat(params[0]!);
      const prompt = stringField(body, "prompt");
      try {
        return { data: await current.generate(prompt, typeof body.topic === "string" ? body.topic : undefined) };
      } catch (error) {
        throw new HttpError(500, "GenerateError", error instanceof Error ? error.message : String(error));
      }
    }),
    // A new chat carrying this one's work on; omp's own `/handoff` would compact this one in place.
    route("POST", "/api/session/:id/handoff", async ({ params, body }) => {
      const current = chat(params[0]!);
      const old = current.record;
      if (old.running) throw new HttpError(409, "SessionBusyError", "Wait for the turn to finish");
      let document: string;
      try {
        document = await current.handoffDocument(typeof body.focus === "string" ? body.focus : undefined);
      } catch (error) {
        throw new HttpError(500, "HandoffError", error instanceof Error ? error.message : String(error));
      }
      const id = sessionIdFor(uuidV7());
      createSession({ id, location: { directory: old.directory }, agent: old.agent, model: old.model });
      const next = live.main(sessionRecord(id));
      await next.rename(`Handoff: ${old.title ?? "chat"}`);
      next.prompt({
        text: `<handoff>\n${document}\n</handoff>\n\nThis is a handoff from an earlier chat. Reply with one short line confirming you are ready. Run no tools.`,
      });
      return { data: { sessionID: id } };
    }),
    route("POST", "/api/session/:id/compact", ({ params, body }) => {
      const current = chat(params[0]!);
      const id = typeof body.id === "string" ? body.id : ascendingId("msg");
      void current.compact(id);
      return {
        data: {
          id,
          sessionID: current.record.id,
          time: { created: Date.now() },
          type: "compaction",
          payload: {},
          delivery: body.delivery === "queue" ? "queue" : "steer",
        },
      };
    }),
    // Undo and redo. A staged undo hides the chat from a prompt on; files stay as they are.
    route("POST", "/api/session/:id/revert/stage", async ({ params, body }) => {
      const messageID = stringField(body, "messageID");
      await chat(params[0]!).stageRevert(messageID);
      return { data: { messageID } };
    }),
    route("DELETE", "/api/session/:id/revert", async ({ params }) => {
      await chat(params[0]!).clearRevert();
    }),
    route("POST", "/api/session/:id/revert/commit", async ({ params }) => {
      await chat(params[0]!).commitRevert();
    }),
    route("POST", "/api/session/:id/view", () => undefined),
    // The app's button for this is removed.
    route("POST", "/api/session/:id/background", () => undefined),
    route("POST", "/api/experimental/session/:id/wait", async ({ params }) => {
      await session(params[0]!).waitIdle();
    }),

    route("GET", "/api/session/:id/inbox", ({ params }) => ({ data: sessionRecord(params[0]!).inbox })),
    route("DELETE", "/api/session/:id/inbox/:inbox", async ({ params }) => {
      await session(params[0]!).cancelInbox(params[1]!);
    }),
    route("PATCH", "/api/session/:id/inbox/:inbox", async ({ params, body }) => {
      if (body.delivery === "steer") await session(params[0]!).steerInbox(params[1]!);
    }),

    route("GET", "/api/session/:id/permission", ({ params }) => ({
      data: pending(sessionRecord(params[0]!)).permissions,
    })),
    route("POST", "/api/session/:id/permission/:request/reply", ({ params, body }) => {
      const { decision } = body;
      if (decision !== "once" && decision !== "always" && decision !== "reject") throw invalid('Bad "decision"');
      if (!session(params[0]!).replyPermission(params[1]!, decision)) {
        throw new HttpError(404, "PermissionNotFoundError", `No pending permission: ${params[1]}`);
      }
    }),
    route("GET", "/api/session/:id/form", ({ params }) => ({ data: pending(sessionRecord(params[0]!)).forms })),
    route("GET", "/api/session/:id/form/:form", ({ params }) => {
      const entry = sessionRecord(params[0]!).forms.get(params[1]!);
      if (!entry) throw new HttpError(404, "FormNotFoundError", `Form not found: ${params[1]}`);
      return { data: { ...entry.form, state: entry.state } };
    }),
    route("POST", "/api/session/:id/form/:form/reply", ({ params, body }) => {
      if (!body.answer || typeof body.answer !== "object") throw invalid('"answer" must be an object');
      if (!session(params[0]!).replyForm(params[1]!, body.answer as FormAnswer)) {
        throw new HttpError(404, "FormNotFoundError", `No pending form: ${params[1]}`);
      }
    }),
    route("DELETE", "/api/session/:id/form/:form", ({ params }) => {
      if (!session(params[0]!).cancelForm(params[1]!)) {
        throw new HttpError(404, "FormNotFoundError", `No pending form: ${params[1]}`);
      }
    }),
    route("GET", "/api/permission/request", ({ query }) =>
      located(query, () => store.running().flatMap((record) => pending(record).permissions)),
    ),
    route("GET", "/api/form", ({ query }) =>
      located(query, () => store.running().flatMap((record) => pending(record).forms)),
    ),

    route("GET", "/api/model", ({ query }) =>
      located(query, async (directory) => (await catalog.models(ompDirectory(directory))).map(toModelInfo)),
    ),
    route("GET", "/api/model/default", ({ query }) =>
      located(query, async (directory) => {
        const { model } = await catalog.defaults(ompDirectory(directory));
        return model && toModelInfo(model);
      }),
    ),
    route("GET", "/api/provider", ({ query }) =>
      located(query, async (directory) => {
        const providers = new Set((await catalog.models(ompDirectory(directory))).map((model) => model.provider));
        return [...providers].map((id) => ({ id, name: formatProviderName(id), activation: "enabled", package: "" }));
      }),
    ),
    route("GET", "/api/agent", ({ query }) =>
      located(query, () =>
        // omp's plan mode off and on.
        ["build", "plan"].map((id) => ({
          id,
          name: id,
          request: { settings: {}, headers: {}, body: {} },
          mode: "primary",
          hidden: false,
          permissions: [],
        })),
      ),
    ),
    route("GET", "/api/command", ({ query }) =>
      located(query, (directory) => catalog.commands(ompDirectory(directory))),
    ),

    // The UI takes a new session's model from the config document, not from `/api/model/default`.
    route("GET", "/api/config", async ({ query }) => {
      const { model, thinkingLevel } = await catalog.defaults(ompDirectory(directoryOf(query)));
      if (!model) return [];
      return [
        { type: "document", info: { model: { providerID: model.provider, model: model.id, variant: thinkingLevel } } },
      ];
    }),
    route("GET", "/api/worktree", () => []),
    empty("/api/integration"),
    route("GET", "/api/skill", ({ query }) => located(query, skills)),
    route("GET", "/api/mcp", ({ query }) => located(query, mcpServers)),
    route("GET", "/api/plugin", ({ query }) => located(query, () => plugins(command))),
    route("POST", "/api/experimental/mcp/:name/connect", ({ params }) => setMcpEnabled(decodeURIComponent(params[0]!), true)),
    route("POST", "/api/experimental/mcp/:name/disconnect", ({ params }) => setMcpEnabled(decodeURIComponent(params[0]!), false)),
    route("GET", "/api/home", async ({ query }) => {
      const directory = directoryOf(query);
      return {
        data: {
          ...homeStats(query.get("range") ?? "1y"),
          changes: await changedFiles(directory),
          folders: recentFolders().slice(0, 3),
          chats: (recentChats(null) as { data: object[] }).data.slice(0, 5),
        },
      };
    }),
    empty("/api/vcs/branch"),
    // Shells still running, for the UI's own terminal tool; omp's run inside a turn.
    empty("/api/shell"),
    route("POST", "/api/worktree/refresh", () => undefined),
    // `no_project` lets the app start a chat in a folder of its own when it is in no project.
    route("GET", "/api/experimental/flag", ({ query }) => located(query, () => ({ no_project: true }))),
    route("GET", "/api/experimental/job", () => ({ data: [] })),
    route("GET", "/api/vcs", ({ query }) =>
      located(query, async (directory) => {
        const git = async (...args: string[]): Promise<string> =>
          (await run("git", args, { cwd: directory, windowsHide: true })).stdout.trim();
        let current: string;
        try {
          current = await git("rev-parse", "--abbrev-ref", "HEAD");
        } catch {
          throw new HttpError(404, "NotFoundError", `Not a git repository: ${directory}`);
        }
        const origin = await git("symbolic-ref", "--short", "refs/remotes/origin/HEAD").catch(() => "");
        return { provider: "git", branch: { current, default: origin.replace(/^origin\//, "") || current } };
      }),
    ),

    route("GET", "/api/fs/read/*", async ({ params, query }) => {
      const file = within(directoryOf(query), params[0]!);
      const stats = await stat(file).catch(() => undefined);
      if (!stats?.isFile()) throw new HttpError(404, "FileNotFoundError", `File not found: ${params[0]}`);
      if (stats.size > MAX_FILE_BYTES) throw new HttpError(413, "PayloadTooLargeError", "File is too large to open");
      return new Binary(await readFile(file), "application/octet-stream");
    }),
    route("GET", "/api/fs/list", ({ query }) =>
      located(query, async (directory) => {
        const folder = within(directory, query.get("path") || ".");
        const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
        return entries
          .filter((entry) => entry.name !== ".git")
          .map((entry): FileEntry => ({
            path: relative(directory, join(folder, entry.name)).replaceAll("\\", "/"),
            type: entry.isDirectory() ? "directory" : "file",
          }))
          .sort((a, b) => a.type.localeCompare(b.type) || a.path.localeCompare(b.path));
      }),
    ),
    route("GET", "/api/fs/find", ({ query }) =>
      located(query, async (directory) => {
        const needle = (query.get("query") ?? "").toLowerCase();
        const type = query.get("type");
        const ranked: FileEntry[][] = [[], [], []];
        for (const entry of await fileEntries(directory)) {
          if (type && entry.type !== type) continue;
          const path = entry.path.toLowerCase();
          const name = path.slice(path.lastIndexOf("/") + 1);
          if (name.startsWith(needle)) ranked[0]!.push(entry);
          else if (name.includes(needle)) ranked[1]!.push(entry);
          else if (path.includes(needle)) ranked[2]!.push(entry);
        }
        return ranked.flat().slice(0, Number(query.get("limit")) || 50);
      }),
    ),
  ];
}
