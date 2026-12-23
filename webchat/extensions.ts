/** What omp is extended with, for the Extensions menu: MCP servers, skills and plugins. */

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadMcpServers } from "../src/main/omp-mcp";
import { loadSkillCommands } from "../src/main/omp-skills";

const AGENT_DIR = join(homedir(), ".omp", "agent");
const PLUGINS_TTL_MS = 60_000;

/** omp reports no live connection state, so an enabled server is listed as on. */
export function mcpServers(directory: string): object[] {
  return loadMcpServers(directory).map(({ name, enabled }) => ({ name, status: { status: enabled ? "connected" : "disabled" } }));
}

/** Turns a server on or off in the user's `mcp.json`, as omp's `/mcp` does; it applies when omp next starts. */
export function setMcpEnabled(name: string, enabled: boolean, path = join(AGENT_DIR, "mcp.json")): void {
  // A file that exists but doesn't parse throws, rather than being overwritten.
  const config: { mcpServers?: Record<string, { enabled?: boolean }>; disabledServers?: string[] } = existsSync(path)
    ? JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""))
    : {};
  const disabled = new Set(config.disabledServers);
  if (enabled) {
    disabled.delete(name);
    const entry = config.mcpServers?.[name];
    if (entry?.enabled === false) entry.enabled = true;
  } else disabled.add(name);
  config.disabledServers = [...disabled];
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(`${path}.tmp`, `${JSON.stringify(config, null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
}

export function skills(directory: string): object[] {
  return loadSkillCommands(directory).map((command) => {
    const name = command.name.replace(/^skill:/, "");
    return { id: name, name, path: "" };
  });
}

interface Listing {
  npm?: { name: string; version?: string; enabled?: boolean }[];
  marketplace?: { id: string; entries?: { version?: string }[] }[];
}

let listed: { at: number; plugins: Promise<object[]> } | undefined;

const plugin = (id: string, source: object, on: boolean): object => ({
  id,
  source,
  features: { server: true },
  state: { status: on ? "active" : "disabled" },
});

/** Installed plugins, and the extension files in omp's own folder. */
export function plugins(ompCommand: string[]): Promise<object[]> {
  if (listed && Date.now() - listed.at < PLUGINS_TTL_MS) return listed.plugins;
  const { promise, resolve, reject } = Promise.withResolvers<object[]>();
  const [executable, ...leading] = ompCommand;
  execFile(executable!, [...leading, "plugin", "list", "--json"], { windowsHide: true, timeout: 20_000 }, (error, stdout) => {
    if (error) {
      listed = undefined;
      return reject(error);
    }
    const listing: Listing = JSON.parse(stdout);
    const folder = join(AGENT_DIR, "extensions");
    const files = existsSync(folder) ? readdirSync(folder).filter((file) => /\.(ts|js)$/.test(file)) : [];
    resolve([
      ...(listing.npm ?? []).map((item) => plugin(item.name, { type: "package", target: item.name, version: item.version }, item.enabled !== false)),
      ...(listing.marketplace ?? []).map((item) => plugin(item.id, { type: "package", target: item.id, version: item.entries?.[0]?.version }, true)),
      ...files.map((file) => plugin(file.replace(/\.(ts|js)$/, ""), { type: "local", path: join(folder, file) }, true)),
    ]);
  });
  listed = { at: Date.now(), plugins: promise };
  return promise;
}
