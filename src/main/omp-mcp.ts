/**
 * MCP servers omp is configured with, read from its own config files.
 *
 * Which of them actually connected is not observable from here (no extension
 * API lists them), so this answers "what is configured and enabled"; the
 * terminal banner scrape in the renderer supplies connected/failed on top.
 * Only omp-native files and the root fallbacks are read — servers omp imports
 * from `.claude`, `.cursor` or codex configs are visible only through that scrape.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { McpServerInfo } from "../shared/ipc";

const USER_DIR = join(homedir(), ".omp", "agent");

function readJsonObject(path: string): Record<string, unknown> | null {
  try {
    if (!existsSync(path)) return null;
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    // An unreadable or half-written file must not hide the others.
    return null;
  }
}

function transportOf(entry: Record<string, unknown>): McpServerInfo["transport"] {
  const type = entry.type;
  if (type === "stdio" || type === "http" || type === "sse") return type;
  if (entry.url) return "http";
  return entry.command ? "stdio" : "unknown";
}

/**
 * Servers visible from `cwd`, first definition of a name winning in omp's
 * precedence order: project `.omp`, then user, then the root fallbacks.
 */
export function loadMcpServers(cwd?: string): McpServerInfo[] {
  const root = cwd ? resolve(cwd) : null;
  const sources: Array<{ path: string; scope: McpServerInfo["scope"] }> = [];
  if (root) {
    sources.push(
      { path: join(root, ".omp", "mcp.json"), scope: "project" },
      { path: join(root, ".omp", ".mcp.json"), scope: "project" },
    );
  }
  sources.push(
    { path: join(USER_DIR, "mcp.json"), scope: "user" },
    { path: join(USER_DIR, ".mcp.json"), scope: "user" },
  );
  if (root) {
    sources.push(
      { path: join(root, "mcp.json"), scope: "project" },
      { path: join(root, ".mcp.json"), scope: "project" },
    );
  }

  const disabledList = readJsonObject(join(USER_DIR, "mcp.json"))?.disabledServers;
  const userDisabled = new Set(
    Array.isArray(disabledList) ? disabledList.filter((name): name is string => typeof name === "string") : [],
  );

  const servers = new Map<string, McpServerInfo>();
  for (const { path, scope } of sources) {
    const declared = readJsonObject(path)?.mcpServers;
    if (!declared || typeof declared !== "object" || Array.isArray(declared)) continue;
    for (const [name, raw] of Object.entries(declared)) {
      if (name === "$schema" || servers.has(name)) continue;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const entry = raw as Record<string, unknown>;
      servers.set(name, {
        name,
        scope,
        transport: transportOf(entry),
        enabled: entry.enabled !== false && !userDisabled.has(name),
      });
    }
  }
  return Array.from(servers.values());
}
