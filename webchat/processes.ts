/**
 * What the omps the bridge starts have running. Each chat has a job holding everything its omps
 * start: detached processes too, and across omp restarts. On Windows that is a job object (no
 * limits; it only says which processes are whose), on Linux an environment mark the processes
 * inherit. omp's per-user daemon, shared with the user's terminal, is never killed; shutting down
 * stops what it holds for no session, and it then exits by itself. Elsewhere all of this does nothing.
 */

import { dlopen, ptr } from "bun:ffi";
import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveTranscript } from "../src/main/transcript";
import { readSessionHeader } from "./history";
import type { Store } from "./store";

const UNITS_TTL_MS = 5000;
const OMP_TIMEOUT_MS = 10_000;
const COMMAND_CHARS = 300;
const DAEMON = /\s__omp_worker_daemon(?=\s|"|$)/;
/** The app's own process, as Windows and as Linux name it. */
const APP: Partial<Record<string, true>> = { "PiShiftSquared.exe": true, PiShiftSquared: true };
/** The environment variable that marks what an omp started, on Linux. */
export const JOB_ENV = "PISHIFT_JOB";
/** Daemon unit states with nothing left to stop. */
const ENDED: Partial<Record<string, true>> = { exited: true, failed: true };
/** Unit kinds the daemon keeps running for minutes after their last session: MCP servers and model workers. */
const LINGERING: Partial<Record<string, true>> = { mcp: true, infer: true };

const PROCESS_TERMINATE = 0x0001;
const PROCESS_SET_QUOTA = 0x0100;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const JOB_PROCESS_IDS = 3;
const JOB_LIMITS = 9;
const JOB_LIMIT_KILL_ON_CLOSE = 0x2000;

export interface ProcessRow {
  parent: number;
  name: string;
}

/** A unit of omp's daemon, as `omp ps --json` lists it. */
export interface Unit {
  id: string;
  kind: string;
  label: string;
  state: string;
  pids: number[];
  /** The omp session that started it. */
  owner?: string | null;
  scope?: { dir?: string };
  /** How many sessions hold it. */
  leases?: number;
}

export interface ProcessEntry {
  pid: number;
  name: string;
  command: string;
  /** Working set in bytes; a unit's is that of its whole tree. */
  memory: number;
  /** Set for a background service of omp's daemon, which is stopped by this ID. */
  unit?: string;
}

export interface ProcessListing {
  chats: { sessionID: string; title: string; processes: ProcessEntry[] }[];
  /** omp's daemon and its workers. */
  shared: ProcessEntry[];
}

function load() {
  const kernel = dlopen("kernel32.dll", {
    CreateJobObjectW: { args: ["ptr", "ptr"], returns: "ptr" },
    AssignProcessToJobObject: { args: ["ptr", "ptr"], returns: "i32" },
    QueryInformationJobObject: { args: ["ptr", "i32", "ptr", "u32", "ptr"], returns: "i32" },
    SetInformationJobObject: { args: ["ptr", "i32", "ptr", "u32"], returns: "i32" },
    IsProcessInJob: { args: ["ptr", "ptr", "ptr"], returns: "i32" },
    OpenProcess: { args: ["u32", "i32", "u32"], returns: "ptr" },
    TerminateProcess: { args: ["ptr", "u32"], returns: "i32" },
    CloseHandle: { args: ["ptr"], returns: "i32" },
    CreateToolhelp32Snapshot: { args: ["u32", "u32"], returns: "ptr" },
    Process32FirstW: { args: ["ptr", "ptr"], returns: "i32" },
    Process32NextW: { args: ["ptr", "ptr"], returns: "i32" },
    K32GetProcessMemoryInfo: { args: ["ptr", "ptr", "u32"], returns: "i32" },
  }).symbols;
  const ntdll = dlopen("ntdll.dll", {
    NtQueryInformationProcess: { args: ["ptr", "i32", "ptr", "u32", "ptr"], returns: "i32" },
  }).symbols;

  const utf16 = new TextDecoder("utf-16le");
  const inside = new Int32Array(1);
  /** Room for the longest command line and its `UNICODE_STRING` header. */
  const scratch = new Uint8Array(65_552);
  const scratchView = new DataView(scratch.buffer);
  /** Whether Bun's own job has been made to leave its processes running; see `keepDetached`. */
  let kept: boolean | undefined;

  const isIn = (process: number, job: number | null): boolean => Boolean(kernel.IsProcessInJob(process, job, inside) && inside[0]);

  /**
   * Bun (libuv) puts its children in a job that kills them all once the bridge exits. A chat's job
   * nests inside it, so what omp detaches, its daemon included, would die with the bridge. That one
   * flag is cleared; the job is found among this process's own handles.
   */
  const keepDetached = (child: number): boolean => {
    const limits = new Uint8Array(144);
    const view = new DataView(limits.buffer);
    let found = false;
    for (let handle = 4; handle <= 0x10000; handle += 4) {
      if (!isIn(child, handle) || !kernel.QueryInformationJobObject(handle, JOB_LIMITS, limits, limits.length, null)) continue;
      const flags = view.getUint32(16, true);
      if (!(flags & JOB_LIMIT_KILL_ON_CLOSE)) continue;
      view.setUint32(16, flags & ~JOB_LIMIT_KILL_ON_CLOSE, true);
      if (!kernel.SetInformationJobObject(handle, JOB_LIMITS, limits, limits.length)) return false;
      found = true;
    }
    return found || !isIn(child, null);
  };

  const withProcess = <T>(access: number, pid: number, use: (handle: number) => T, gone: T): T => {
    const handle = kernel.OpenProcess(access, 0, pid);
    if (!handle) return gone;
    try {
      return use(handle);
    } finally {
      kernel.CloseHandle(handle);
    }
  };

  return {
    /** Puts `pid` in `job`, or in a new one; returns the job, if there is one. */
    assign(job: number | undefined, pid: number): number | undefined {
      return withProcess(
        PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION,
        pid,
        (handle) => {
          if (kept === undefined) {
            kept = keepDetached(handle);
            if (!kept) console.warn("processes: Bun's job object was not found, so agent processes are not tracked");
          }
          if (!kept) return job;
          const into = job ?? kernel.CreateJobObjectW(null, null);
          // An administrator's process refuses; it is left alone.
          kernel.AssignProcessToJobObject(into, handle);
          return into;
        },
        job,
      );
    },

    members(job: number): number[] {
      // Two DWORD counts, then the IDs.
      const list = new BigUint64Array(4097);
      if (!kernel.QueryInformationJobObject(job, JOB_PROCESS_IDS, list, list.byteLength, null)) return [];
      return Array.from(list.subarray(1, 1 + new Uint32Array(list.buffer, 4, 1)[0]!), Number);
    },

    /** Every process on the machine, by ID. */
    table(): Map<number, ProcessRow> {
      const table = new Map<number, ProcessRow>();
      const snapshot = kernel.CreateToolhelp32Snapshot(2, 0);
      // PROCESSENTRY32W.
      const entry = new Uint8Array(568);
      const view = new DataView(entry.buffer);
      view.setUint32(0, entry.length, true);
      for (let more = kernel.Process32FirstW(snapshot, entry); more; more = kernel.Process32NextW(snapshot, entry)) {
        let end = 44;
        while (end < 564 && view.getUint16(end, true)) end += 2;
        table.set(view.getUint32(8, true), { parent: view.getUint32(32, true), name: utf16.decode(entry.subarray(44, end)) });
      }
      kernel.CloseHandle(snapshot);
      return table;
    },

    command(pid: number): string {
      return withProcess(
        PROCESS_QUERY_LIMITED_INFORMATION,
        pid,
        (handle) => {
          // ProcessCommandLineInformation: a UNICODE_STRING pointing further into the same buffer.
          if (ntdll.NtQueryInformationProcess(handle, 60, scratch, scratch.length, null) !== 0) return "";
          const start = Number(scratchView.getBigUint64(8, true)) - ptr(scratch);
          return utf16.decode(scratch.subarray(start, start + scratchView.getUint16(0, true)));
        },
        "",
      );
    },

    memory(pid: number): number {
      return withProcess(
        PROCESS_QUERY_LIMITED_INFORMATION,
        pid,
        (handle) => {
          // PROCESS_MEMORY_COUNTERS.
          const counters = new BigUint64Array(9);
          return kernel.K32GetProcessMemoryInfo(handle, counters, counters.byteLength) ? Number(counters[2]) : 0;
        },
        0,
      );
    },

    /** Kills `pid`; with `job`, only if it is still in it, so a reused ID is never hit. */
    terminate(pid: number, job?: number): boolean {
      return withProcess(
        PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION,
        pid,
        (handle) => (job === undefined || isIn(handle, job)) && Boolean(kernel.TerminateProcess(handle, 1)),
        false,
      );
    },
  };
}

/** The same operations from `/proc`: a job is the set of marks (`JOB_ENV`) of a chat's omps. */
export function loadLinux() {
  const jobs: Set<string>[] = [];

  /** A file of `/proc/<pid>`; empty once the process is gone, or when it is another user's. */
  const proc = (pid: number, file: string): string => {
    try {
      return readFileSync(`/proc/${pid}/${file}`, "utf8");
    } catch {
      return "";
    }
  };

  /** Undefined for a process that is gone or only waits to be reaped. */
  const row = (pid: number): ProcessRow | undefined => {
    // `pid (name) state parent …`; the name may itself hold spaces and brackets.
    const stat = proc(pid, "stat");
    const end = stat.lastIndexOf(")");
    const [state, parent] = stat.slice(end + 2).split(" ", 2);
    if (end < 0 || state === "Z") return undefined;
    return { parent: Number(parent), name: stat.slice(stat.indexOf("(") + 1, end) };
  };

  const mark = (pid: number): string | undefined =>
    proc(pid, "environ")
      .split("\0")
      .find((entry) => entry.startsWith(`${JOB_ENV}=`))
      ?.slice(JOB_ENV.length + 1);

  const marked = (job: number, pid: number): boolean => {
    const found = mark(pid);
    return found !== undefined && jobs[job]!.has(found);
  };

  const table = (): Map<number, ProcessRow> => {
    const rows = new Map<number, ProcessRow>();
    for (const name of readdirSync("/proc")) {
      const pid = Number(name);
      if (!pid) continue;
      const found = row(pid);
      if (found) rows.set(pid, found);
    }
    return rows;
  };

  return {
    assign(job: number | undefined, pid: number): number | undefined {
      const found = mark(pid);
      if (found === undefined) return job;
      const into = job ?? jobs.push(new Set()) - 1;
      jobs[into]!.add(found);
      return into;
    },

    /** The marked processes, and what they started with an environment of its own. */
    members(job: number): number[] {
      const rows = table();
      return [...descendants(rows, [...rows.keys()].filter((pid) => marked(job, pid)))].filter((pid) => rows.has(pid));
    },

    table,

    command(pid: number): string {
      return proc(pid, "cmdline").replaceAll("\0", " ").trimEnd();
    },

    memory(pid: number): number {
      return Number(/^VmRSS:\s+(\d+)/m.exec(proc(pid, "status"))?.[1] ?? 0) * 1024;
    },

    /** Kills `pid`; with `job`, only if it or what started it is marked, so a reused ID is never hit. */
    terminate(pid: number, job?: number): boolean {
      if (job !== undefined) {
        let each = pid;
        while (each > 1 && !marked(job, each)) each = row(each)?.parent ?? 0;
        if (each <= 1) return false;
      }
      try {
        process.kill(pid, "SIGKILL");
        return true;
      } catch {
        return false;
      }
    },
  };
}

const os = process.platform === "win32" ? load() : process.platform === "linux" ? loadLinux() : undefined;

/** `roots` and everything started from them that is still running. */
function descendants(table: Map<number, ProcessRow>, roots: number[]): Set<number> {
  const children = new Map<number, number[]>();
  for (const [pid, row] of table) {
    const siblings = children.get(row.parent);
    if (siblings) siblings.push(pid);
    else children.set(row.parent, [pid]);
  }
  const found = new Set(roots);
  // A set's iterator reaches what is added while it runs.
  for (const pid of found) for (const child of children.get(pid) ?? []) found.add(child);
  return found;
}

/**
 * What no kill may touch: the daemon's tree, the app, the daemon's units other than the services of
 * `owners`' chats (an `external` one is an agent's own process), and `self` with its ancestors.
 */
export function spared(
  table: Map<number, ProcessRow>,
  daemons: number[],
  units: Unit[],
  owners: Map<string, string>,
  self: number,
): Set<number> {
  const roots = [...daemons];
  for (const [pid, row] of table) if (APP[row.name]) roots.push(pid);
  for (const unit of units) {
    if (unit.kind !== "external" && !(unit.kind === "proc" && owners.has(unit.owner!))) roots.push(...unit.pids);
  }
  const keep = descendants(table, roots);
  const seen = new Set<number>();
  for (let pid: number | undefined = self; pid && !seen.has(pid); pid = table.get(pid)?.parent) {
    seen.add(pid);
    keep.add(pid);
  }
  return keep;
}

function daemonsIn(table: Map<number, ProcessRow>): number[] {
  return [...table.keys()].filter((pid) => DAEMON.test(os!.command(pid)));
}

/** Kills `pid` and what it started, sparing omp's daemon; false where this can't be done. */
export function killTree(pid: number): boolean {
  if (!os) return false;
  const table = os.table();
  const daemon = descendants(table, daemonsIn(table));
  for (const each of descendants(table, [pid])) if (!daemon.has(each)) os.terminate(each);
  return true;
}

export class Processes {
  /** Job handles by chat ID; "" holds the omps of no chat. */
  private readonly jobs = new Map<string, number>();
  /** The omp session IDs each chat has gone by while this bridge ran it. */
  private readonly sessions = new Map<string, Set<string>>();
  /** A transcript's session ID, which never changes. */
  private readonly headers = new Map<string, string>();
  private listed?: { at: number; units: Promise<Unit[]> };

  constructor(
    private readonly ompCommand: string[],
    private readonly store: Store,
  ) {}

  /** An omp just spawned for `chat`, before it has started anything. */
  assign(chat: string, pid: number): void {
    const job = os?.assign(this.jobs.get(chat), pid);
    if (job !== undefined) this.jobs.set(chat, job);
  }

  /** `chat`'s omp goes by the session ID `ompId`. */
  ran(chat: string, ompId: string): void {
    const known = this.sessions.get(chat);
    if (known) known.add(ompId);
    else this.sessions.set(chat, new Set([ompId]));
  }

  async list(): Promise<ProcessListing> {
    if (!os) return { chats: [], shared: [] };
    const units = await this.units();
    const owners = this.owners(units);
    const table = os.table();
    const daemons = daemonsIn(table);
    const keep = spared(table, daemons, units, owners, process.pid);
    const entry = (pid: number): ProcessEntry => {
      const command = os.command(pid);
      return {
        pid,
        name: table.get(pid)!.name,
        command: command.length > COMMAND_CHARS ? `${command.slice(0, COMMAND_CHARS)}…` : command,
        memory: os.memory(pid),
      };
    };
    const services = new Set<number>();
    const chats: ProcessListing["chats"] = [];
    for (const chat of new Set([...this.sessions.keys(), ...this.jobs.keys()])) {
      if (!chat) continue;
      const job = this.jobs.get(chat);
      const processes = job === undefined ? [] : os.members(job).filter((pid) => table.has(pid) && !keep.has(pid)).map(entry);
      for (const unit of units) {
        const first = unit.pids.find((pid) => table.has(pid));
        if (unit.kind !== "proc" || owners.get(unit.owner!) !== chat || first === undefined) continue;
        let memory = 0;
        for (const pid of descendants(table, unit.pids)) {
          services.add(pid);
          memory += os.memory(pid);
        }
        processes.push({ ...entry(first), name: unit.label, memory, unit: unit.id });
      }
      if (processes.length) chats.push({ sessionID: chat, title: this.store.find(chat)?.title?.split("\n")[0] ?? "Untitled Session", processes });
    }
    const shared = [...descendants(table, daemons)].filter((pid) => table.has(pid) && !services.has(pid)).map(entry);
    return { chats, shared };
  }

  /**
   * Stop one listed process with what it started, or one service. A chat's own omp is released
   * instead, which saves its session. False for anything that isn't a chat's.
   */
  async stop(
    target: { pid?: number; unit?: string },
    live: { ompPid(chat: string): number | undefined; release(chat: string): Promise<void> },
  ): Promise<boolean> {
    if (!os) return false;
    const units = await this.units(true);
    const owners = this.owners(units);
    if (target.unit !== undefined) {
      const unit = units.find((each) => each.id === target.unit && each.kind === "proc" && owners.has(each.owner!));
      if (!unit) return false;
      await this.stopUnit(unit);
      return true;
    }
    const pid = target.pid!;
    for (const [chat, job] of this.jobs) {
      if (!chat) continue;
      const members = new Set(os.members(job));
      if (!members.has(pid)) continue;
      const table = os.table();
      const keep = spared(table, daemonsIn(table), units, owners, process.pid);
      if (keep.has(pid)) return false;
      if (live.ompPid(chat) === pid) await live.release(chat);
      else for (const each of descendants(table, [pid])) if (members.has(each) && !keep.has(each)) os.terminate(each, job);
      return true;
    }
    return false;
  }

  /**
   * Stop the services of the chats this run had, kill whatever their omps left running, then stop
   * the daemon's MCP servers and model workers that no session holds anymore.
   */
  async shutdown(): Promise<void> {
    if (!os) return;
    const units = await this.units(true);
    const owners = this.owners(units);
    await this.stopUnits(units.filter((unit) => unit.kind === "proc" && owners.has(unit.owner!)));
    // A process can start another while this runs, so look again until none are left.
    for (let pass = 0; pass < 3; pass++) {
      const table = os.table();
      const keep = spared(table, daemonsIn(table), units, owners, process.pid);
      let killed = false;
      for (const job of this.jobs.values()) {
        for (const pid of os.members(job)) if (!keep.has(pid) && os.terminate(pid, job)) killed = true;
      }
      if (!killed) break;
    }
    // Listed again: the omps that are gone have let go of theirs.
    await this.stopUnits((await this.units(true)).filter((unit) => LINGERING[unit.kind] && unit.leases === 0));
  }

  private units(fresh = false): Promise<Unit[]> {
    if (!fresh && this.listed && Date.now() - this.listed.at < UNITS_TTL_MS) return this.listed.units;
    const units = this.omp(["ps", "--all", "--json"]).then(
      (output) => {
        // omp's own listing, in the shape `omp ps --json` prints.
        const listing = JSON.parse(output) as { reports: { units: Unit[] }[] };
        return listing.reports.flatMap((report) => report.units);
      },
      (error: Error) => {
        console.warn(`processes: omp ps: ${error.message}`);
        return [];
      },
    );
    this.listed = { at: Date.now(), units };
    return units;
  }

  private async stopUnits(units: Unit[]): Promise<void> {
    await Promise.all(
      units
        .filter((unit) => !ENDED[unit.state])
        .map((unit) => this.stopUnit(unit).catch((error) => console.warn(`processes: ${unit.label}: ${error.message}`))),
    );
  }

  private async stopUnit(unit: Unit): Promise<void> {
    await this.omp(["ps", "stop", unit.id, ...(unit.scope?.dir ? [`--dir=${unit.scope.dir}`] : [])]);
    this.listed = undefined;
  }

  private omp(args: string[]): Promise<string> {
    const { promise, resolve, reject } = Promise.withResolvers<string>();
    const [executable, ...leading] = this.ompCommand;
    const options = { windowsHide: true, timeout: OMP_TIMEOUT_MS, maxBuffer: 16 << 20 };
    const child = execFile(executable!, [...leading, ...args], options, (error, stdout) => (error ? reject(error) : resolve(stdout)));
    child.stdin?.end();
    return promise;
  }

  /**
   * The chat behind each omp session ID of this run's chats and their subagents. The subagents'
   * transcripts are only read when there is a service to attribute.
   */
  private owners(units: Unit[]): Map<string, string> {
    const owners = new Map<string, string>();
    if (!units.some((unit) => unit.kind === "proc" && !ENDED[unit.state])) return owners;
    for (const [chat, ids] of this.sessions) {
      const directory = this.store.find(chat)?.directory ?? null;
      for (const id of ids) {
        owners.set(id, chat);
        const folder = resolveTranscript(id, directory)?.replace(/\.jsonl$/, "");
        if (!folder) continue;
        let files: string[];
        try {
          files = readdirSync(folder, { recursive: true, encoding: "utf8" });
        } catch {
          // No subagents: the session has no folder.
          continue;
        }
        for (const file of files) {
          if (!file.endsWith(".jsonl")) continue;
          const path = join(folder, file);
          const child = this.headers.get(path) ?? readSessionHeader(path).id;
          if (!child) continue;
          this.headers.set(path, child);
          owners.set(child, chat);
        }
      }
    }
    return owners;
  }
}

