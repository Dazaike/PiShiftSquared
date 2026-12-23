/**
 * The model switcher's list: PiShift's own (ordered, renamed, with custom icons). It follows
 * PiShift's settings until the list is edited here; after that the web copy wins, because a running
 * PiShift would overwrite anything written into its settings file.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_PERSISTED_SETTINGS } from "../src/shared/defaults";
import type { CustomModelConfig } from "../src/shared/ipc";
import type { OmpModel } from "./wire";

const MAX_ICON_BYTES = 2 * 1024 * 1024;
const ICON_TIMEOUT_MS = 10_000;

export interface PickerEntry extends CustomModelConfig {
  /** The catalog model this entry selects; absent when omp does not offer it. */
  model?: { providerID: string; id: string };
  /** Where the UI fetches the custom icon from this server. */
  icon?: string;
}

export interface Icon {
  body: Buffer;
  type: string;
}

function userDataDir(): string {
  if (process.platform === "win32") return join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "PiShift");
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "PiShift");
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "PiShift");
}

/** PiShift's persisted settings; empty when it has never run on this machine. */
export function pishiftSettings(): { customModels?: unknown; usageTracker?: unknown; recentFolders?: unknown } {
  try {
    return JSON.parse(readFileSync(join(userDataDir(), "state.json"), "utf8"));
  } catch {
    return {};
  }
}

export function pishiftModels(): CustomModelConfig[] {
  const list = parseModels(pishiftSettings().customModels);
  return list?.length ? list : (DEFAULT_PERSISTED_SETTINGS.customModels ?? []);
}

/** A model list from outside, or undefined when it is not one. */
export function parseModels(value: unknown): CustomModelConfig[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const list: CustomModelConfig[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== "object" || !("id" in item) || typeof item.id !== "string") return undefined;
    const id = item.id.trim();
    if (!id || seen.has(id.toLowerCase())) return undefined;
    seen.add(id.toLowerCase());
    const name = "name" in item && typeof item.name === "string" ? item.name.trim() : "";
    const provider = "provider" in item && typeof item.provider === "string" ? item.provider.trim() : "";
    const iconUrl = "iconUrl" in item && typeof item.iconUrl === "string" ? item.iconUrl.trim() : "";
    list.push({
      id,
      name: name || id,
      provider: provider || "generic",
      iconUrl: iconUrl || undefined,
      hidden: "hidden" in item && item.hidden === true ? true : undefined,
    });
  }
  return list;
}

export const iconKey = (entry: CustomModelConfig): string => `${entry.provider}/${entry.id}`;

export function resolveEntries(list: CustomModelConfig[], catalog: OmpModel[]): PickerEntry[] {
  return list.map((entry) => {
    const id = entry.id.toLowerCase();
    const provider = entry.provider.toLowerCase();
    const sameId = catalog.filter((model) => model.id.toLowerCase() === id);
    // Like `/m`, fall back to the same model ID under another provider.
    const found = sameId.find((model) => model.provider.toLowerCase() === provider) ?? sameId[0];
    return {
      ...entry,
      model: found && { providerID: found.provider, id: found.id },
      // The URL is part of the path so an edited icon is never served from a cache.
      icon: entry.iconUrl
        ? `/api/picker/icon?key=${encodeURIComponent(iconKey(entry))}&v=${createHash("sha1").update(entry.iconUrl).digest("hex").slice(0, 8)}`
        : undefined,
    };
  });
}

export class Icons {
  private readonly cache = new Map<string, Promise<Icon | undefined>>();

  /** Callers pass only URLs the user saved in a setting. */
  get(url: string | undefined): Promise<Icon | undefined> {
    if (!url || !/^(https?:|data:image\/)/i.test(url)) return Promise.resolve(undefined);
    let icon = this.cache.get(url);
    if (!icon) {
      icon = this.fetch(url);
      this.cache.set(url, icon);
      void icon.then((found) => {
        if (!found) this.cache.delete(url);
      });
    }
    return icon;
  }

  private async fetch(url: string): Promise<Icon | undefined> {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(ICON_TIMEOUT_MS) });
      const type = response.headers.get("content-type")?.split(";")[0] ?? "";
      if (!response.ok || !type.startsWith("image/")) return undefined;
      const body = Buffer.from(await response.arrayBuffer());
      return body.length <= MAX_ICON_BYTES ? { body, type } : undefined;
    } catch {
      return undefined;
    }
  }
}
