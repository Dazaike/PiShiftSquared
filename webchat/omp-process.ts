/** One `omp --mode rpc-ui` child: JSONL framing, protocol v2 chunks, request/response by id, shutdown. */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, setPriority } from "node:os";
import { StringDecoder } from "node:string_decoder";
import { JOB_ENV, killTree } from "./processes";
import type { OmpFrame } from "./wire";

const READY_TIMEOUT_MS = 60_000;
const ACK_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 5000;
const STDERR_TAIL = 4096;

/** `extension_ui_request` methods that block omp until answered. */
export const DIALOG_METHODS: Partial<Record<string, true>> = {
  select: true,
  confirm: true,
  input: true,
  editor: true,
  form: true,
  ask: true,
};

export interface OmpCommand {
  type: string;
  id?: string;
  [field: string]: unknown;
}

export interface OmpStartOptions {
  /** Executable and leading arguments. */
  command: string[];
  args: string[];
  cwd: string;
  readyTimeoutMs?: number;
  /** Told the child's process ID as soon as it is spawned, before it has started anything. */
  started?: (pid: number) => void;
  onFrame: (frame: OmpFrame, omp: OmpProcess) => void;
}

interface Pending {
  resolve: (data: unknown) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
}

export class OmpProcess {
  /** Resolves with the exit code once the child is gone. */
  readonly exit: Promise<number | null>;
  /** True once we asked it to stop, so the exit is expected. */
  stopping = false;
  stderr = "";
  private exited = false;
  private sequence = 0;
  private buffer = "";
  private chunks: Buffer[] = [];
  private readonly notices: string[] = [];
  private readonly pending = new Map<string, Pending>();
  private readonly decoder = new StringDecoder("utf8");
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly ready = Promise.withResolvers<void>();

  private constructor(private readonly options: OmpStartOptions) {
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (key.startsWith("PISHIFT_")) delete env[key];
    // omp's local models run on the graphics card (DirectML); it falls back to the CPU by itself.
    if (process.platform === "win32") env.PI_TINY_DEVICE ??= "dml";
    // What this omp starts inherits the mark, which is how Linux tells whose a process is.
    if (process.platform === "linux") env[JOB_ENV] = randomUUID();
    // The model notes what each command is for, which the app shows as its name. omp asks for that
    // in its terminal, not over RPC.
    env.PI_INTENT_TRACING ??= "1";
    const [executable, ...leading] = options.command;
    this.child = spawn(executable!, [...leading, ...options.args], {
      cwd: options.cwd,
      env,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    // Everything omp starts inherits it (shells, builds, its model workers), so typing wins over agent work.
    if (this.child.pid) {
      try {
        setPriority(this.child.pid, constants.priority.PRIORITY_BELOW_NORMAL);
      } catch {
        // It may already have exited.
      }
      options.started?.(this.child.pid);
    }

    const gone = Promise.withResolvers<number | null>();
    this.exit = gone.promise;
    const finish = (code: number | null, reason: string): void => {
      if (this.exited) return;
      this.exited = true;
      const error = new Error([reason, ...this.notices, this.stderr.trim()].filter(Boolean).join("\n"));
      this.ready.reject(error);
      for (const request of this.pending.values()) {
        clearTimeout(request.timer);
        request.reject(error);
      }
      this.pending.clear();
      gone.resolve(code);
    };
    this.child.on("error", (error) => finish(null, error.message));
    // "close" rather than "exit": stdout and stderr are fully drained by then.
    this.child.on("close", (code) => finish(code, `omp exited with code ${code}`));
    this.child.stdin.on("error", () => {});
    this.child.stderr.on("data", (data: Buffer) => {
      this.stderr = (this.stderr + data.toString("utf8")).slice(-STDERR_TAIL);
    });
    this.child.stdout.on("data", (data: Buffer) => this.read(data));
  }

  /** Spawn and wait until the child speaks protocol v2. */
  static async start(options: OmpStartOptions): Promise<OmpProcess> {
    const omp = new OmpProcess(options);
    const timer = setTimeout(() => omp.kill(), options.readyTimeoutMs ?? READY_TIMEOUT_MS);
    try {
      await omp.ready.promise;
      await omp.request({ type: "negotiate_protocol", protocolVersion: 2 });
    } finally {
      clearTimeout(timer);
    }
    return omp;
  }

  private read(data: Buffer): void {
    this.buffer += this.decoder.write(data);
    let start = 0;
    for (let end = this.buffer.indexOf("\n"); end >= 0; end = this.buffer.indexOf("\n", start)) {
      const line = this.buffer.slice(start, end);
      start = end + 1;
      if (line.trim()) this.line(line);
    }
    this.buffer = this.buffer.slice(start);
  }

  private line(line: string): void {
    let frame: OmpFrame & { index?: number; count?: number; byteLength?: number };
    try {
      frame = JSON.parse(line);
    } catch {
      console.warn(`omp: unreadable frame: ${line.slice(0, 200)}`);
      return;
    }
    if (frame.type === "rpc_chunk") {
      if (frame.index !== this.chunks.length) this.chunks = [];
      if (frame.index !== this.chunks.length) return;
      this.chunks.push(Buffer.from(frame.data as string, "base64"));
      if (this.chunks.length < frame.count!) return;
      const whole = Buffer.concat(this.chunks);
      this.chunks = [];
      if (whole.length === frame.byteLength) this.line(whole.toString("utf8"));
      return;
    }
    if (frame.type === "ready") {
      this.ready.resolve();
      return;
    }
    if (frame.type === "notice" && typeof frame.message === "string") this.notices.push(frame.message);
    if (frame.type === "response" && frame.id) {
      const request = this.pending.get(frame.id);
      if (request) {
        this.pending.delete(frame.id);
        clearTimeout(request.timer);
        if (frame.success) request.resolve(frame.data);
        else request.reject(new Error(typeof frame.error === "string" ? frame.error : `${frame.command} failed`));
        return;
      }
    }
    try {
      this.options.onFrame(frame, this);
    } catch (error) {
      console.error(`omp: failed to handle ${frame.type}`, error);
    }
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  /** A request is still waiting for its answer, such as a long shell command. */
  get waiting(): boolean {
    return this.pending.size > 0;
  }

  send(frame: object): void {
    if (!this.exited && this.child.stdin.writable) this.child.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  /** `timeoutMs` 0 waits for as long as the command runs. */
  request<T = unknown>(command: OmpCommand, timeoutMs = ACK_TIMEOUT_MS): Promise<T> {
    if (this.exited) return Promise.reject(new Error("omp is not running"));
    const id = command.id ?? `req-${++this.sequence}`;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const request: Pending = { resolve, reject };
    if (timeoutMs) {
      request.timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`omp did not answer ${command.type}`));
      }, timeoutMs);
    }
    this.pending.set(id, request);
    this.send({ ...command, id });
    return promise as Promise<T>;
  }

  private kill(): void {
    if (this.exited || !this.child.pid) return;
    // `child.kill()` alone leaves omp's workers behind on Windows.
    if (!killTree(this.child.pid)) this.child.kill("SIGKILL");
  }

  async stop(streaming: boolean): Promise<void> {
    this.stopping = true;
    if (this.exited) return;
    if (streaming) this.send({ type: "abort" });
    this.child.stdin.end();
    const timer = setTimeout(() => this.kill(), STOP_TIMEOUT_MS);
    await this.exit;
    clearTimeout(timer);
  }
}
