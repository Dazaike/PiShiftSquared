/**
 * Whether a newer PiShift² release or omp is out, and installing one when the user asks. Nothing
 * installs by itself. Installs run as jobs: the app's writes time out after 15 s, so it polls.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { stripVTControlCharacters, promisify } from "node:util";

const RELEASE_URL = "https://api.github.com/repos/Dazaike/PiShiftSquared/releases/latest";
const CHECK_MS = 6 * 60 * 60 * 1000;
const RETRY_MS = 15 * 60 * 1000;
const run = promisify(execFile);

export type UpdateTarget = "app" | "omp";

export interface UpdateStatus {
  current?: string;
  latest?: string;
  available: boolean;
  busy: boolean;
  /** Why the last install failed. */
  error?: string;
}

export interface UpdatesOptions {
  /** The install folder, or a development checkout. */
  root: string;
  /** omp executable and leading arguments. */
  command: string[];
  /** The port the bridge serves, which the app's installer waits on. */
  port: () => number;
  /** omp was replaced: what still runs the old one can go. */
  ompUpdated: () => Promise<void>;
  fetch?: typeof fetch;
}

/** Whether `latest` is a later `major.minor.patch` than `current`. */
export function newer(latest: string, current: string): boolean {
  const parts = (version: string) => /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim())?.slice(1).map(Number);
  const to = parts(latest);
  const from = parts(current);
  if (!to || !from) return false;
  const at = to.findIndex((part, index) => part !== from[index]);
  return at >= 0 && to[at]! > from[at]!;
}

interface Found {
  current: string;
  latest?: string;
}

/** One thing that updates: its cached check and its install job. */
class Item {
  private found: Partial<Found> = {};
  private due = 0;
  private checking?: Promise<void>;
  private error?: string;
  busy = false;

  constructor(
    private readonly look: () => Promise<Found>,
    private readonly install: () => Promise<void>,
  ) {}

  get status(): UpdateStatus {
    const { current, latest } = this.found;
    const available = current !== undefined && latest !== undefined && newer(latest, current);
    return { current, latest, available, busy: this.busy, error: this.error };
  }

  check(force = false): Promise<void> {
    if (!force && (this.busy || Date.now() < this.due)) return Promise.resolve();
    this.checking ??= this.look()
      .then((found) => {
        this.found = found;
        this.due = Date.now() + CHECK_MS;
      })
      .catch((error: unknown) => {
        // What an earlier check found still stands.
        this.due = Date.now() + RETRY_MS;
        console.warn(`Update check failed: ${message(error)}`);
      })
      .finally(() => {
        this.checking = undefined;
      });
    return this.checking;
  }

  /** Whether an install is now running. */
  start(): boolean {
    if (this.busy) return true;
    if (!this.status.available) return false;
    this.busy = true;
    this.error = undefined;
    void this.install()
      .catch((error: unknown) => {
        this.error = message(error);
      })
      .finally(() => {
        this.busy = false;
      });
    return true;
  }
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** omp's own output says more than the exit code. */
async function omp(command: string[], args: string[], timeout: number): Promise<string> {
  const [executable, ...leading] = command;
  // `omp update` replaces the first omp on PATH, which is not always the one PiShift² runs.
  const env = { ...process.env };
  const path = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  env[path] = `${dirname(executable!)}${delimiter}${env[path] ?? ""}`;
  const pending = run(executable!, [...leading, ...args], { env, timeout, windowsHide: true, maxBuffer: 10 << 20 });
  // Never leave it waiting on a prompt.
  pending.child.stdin?.end();
  try {
    const { stdout, stderr } = await pending;
    return stripVTControlCharacters(`${stdout}\n${stderr}`);
  } catch (error) {
    const { stdout = "", stderr = "", killed } = error as { stdout?: string; stderr?: string; killed?: boolean };
    if (killed) throw new Error(`omp ${args.join(" ")} timed out`);
    const tail = stripVTControlCharacters(`${stdout}\n${stderr}`).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    throw new Error(tail.slice(-3).join(" | ") || message(error));
  }
}

async function checkOmp(command: string[]): Promise<Found> {
  const output = await omp(command, ["update", "--check"], 45_000);
  const current = /Current version:\s*v?(\d+\.\d+\.\d+)/i.exec(output)?.[1];
  const latest = /New version(?: available:)?\s*v?(\d+\.\d+\.\d+)/i.exec(output)?.[1];
  // Unfamiliar output is a failed check, never "up to date".
  if (!current || !(latest || /up to date/i.test(output))) throw new Error(`Unrecognized output from omp update --check: ${output.trim().slice(0, 200)}`);
  return { current, latest };
}

interface Asset {
  name: string;
  browser_download_url: string;
  digest?: string | null;
}

export class Updates {
  private readonly items: Record<UpdateTarget, Item>;
  /** The newest release's zip. */
  private asset?: Asset;

  constructor(private readonly options: UpdatesOptions) {
    this.items = {
      app: new Item(
        () => this.checkApp(),
        () => this.installApp(),
      ),
      omp: new Item(
        () => checkOmp(options.command),
        () => this.installOmp(),
      ),
    };
  }

  async state(): Promise<Record<UpdateTarget, UpdateStatus>> {
    await Promise.all([this.items.app.check(), this.items.omp.check()]);
    return { app: this.items.app.status, omp: this.items.omp.status };
  }

  /** Whether `target`'s install is now running. One at a time: the app's stops the bridge. */
  start(target: UpdateTarget): boolean {
    const other = this.items[target === "app" ? "omp" : "app"];
    return !other.busy && this.items[target].start();
  }

  private async request(url: string, timeout: number): Promise<Response> {
    const response = await (this.options.fetch ?? fetch)(url, {
      headers: { "user-agent": "PiShiftSquared", accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(timeout),
    });
    if (!response.ok) throw new Error(`${new URL(url).host} answered ${response.status}`);
    return response;
  }

  private async checkApp(): Promise<Found> {
    const { version } = JSON.parse(readFileSync(join(this.options.root, "package.json"), "utf8")) as { version: string };
    // Only an installed copy replaces itself; a development checkout is git's.
    if (!existsSync(join(this.options.root, "PiShiftSquared.exe"))) return { current: version };
    const release = (await (await this.request(RELEASE_URL, 20_000)).json()) as { tag_name: string; assets: Asset[] };
    const latest = release.tag_name.replace(/^v/, "");
    this.asset = release.assets.find((asset) => asset.name === `PiShiftSquared-${latest}-windows-x64.zip`);
    // A release still uploading has no zip yet.
    return { current: version, latest: this.asset && latest };
  }

  /** Downloads and unpacks the release, then hands over to `update.ps1`, which closes the app. */
  private async installApp(): Promise<void> {
    const asset = this.asset!;
    const sha256 = /^sha256:([0-9a-f]{64})$/i.exec(asset.digest ?? "")?.[1]?.toLowerCase();
    if (!sha256) throw new Error("The release has no checksum, so it was not installed");
    const work = await mkdtemp(join(tmpdir(), "PiShiftSquared-update-"));
    try {
      const zip = join(work, asset.name);
      const hash = createHash("sha256");
      const response = await this.request(asset.browser_download_url, 15 * 60 * 1000);
      const file = await open(zip, "w");
      try {
        for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
          hash.update(chunk);
          await file.write(chunk);
        }
      } finally {
        await file.close();
      }
      if (hash.digest("hex") !== sha256) throw new Error("The download did not match the release's checksum");
      // Windows' tar reads zips; Git's, which may come first on PATH, does not.
      const tar = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
      await run(tar, ["-xf", zip, "-C", work], { windowsHide: true, timeout: 5 * 60 * 1000 });
      const source = join(work, "PiShiftSquared");
      if (!existsSync(join(source, "PiShiftSquared.exe")) || !existsSync(join(source, "webchat", "native.ps1"))) {
        throw new Error("The download is not a PiShift² release");
      }
      await this.launchInstaller(source, work);
    } catch (error) {
      await rm(work, { recursive: true, force: true });
      throw error;
    }
    // The installer stops this bridge. Still here after this long, it failed to start.
    await sleep(2 * 60 * 1000, undefined, { ref: false });
    throw new Error("The update did not start");
  }

  /** Outside the bridge's process tree, which closing the app takes down: WMI starts it. */
  private async launchInstaller(source: string, work: string): Promise<void> {
    const { root } = this.options;
    const line =
      `conhost.exe --headless powershell -NoProfile -ExecutionPolicy Bypass -File "${join(root, "webchat", "update.ps1")}"` +
      ` -Dest "${root}" -Source "${source}" -Work "${work}" -Port ${this.options.port()} -BridgeId ${process.pid}`;
    await run(
      join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "exit (Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $env:PISHIFT_UPDATE }).ReturnValue",
      ],
      { env: { ...process.env, PISHIFT_UPDATE: line }, windowsHide: true, timeout: 30_000 },
    );
  }

  private async installOmp(): Promise<void> {
    const wanted = this.items.omp.status.latest!;
    // The release binary is large; a slow link must not be cut off.
    await omp(this.options.command, ["update"], 10 * 60 * 1000);
    await this.items.omp.check(true);
    const { current, available } = this.items.omp.status;
    // Exit code 0 alone does not prove anything changed.
    if (available) throw new Error(`omp update finished, but omp is still ${current} (expected ${wanted})`);
    await this.options.ompUpdated();
  }
}
