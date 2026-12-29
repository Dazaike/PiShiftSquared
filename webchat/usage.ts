/**
 * PiShift's provider usage strip. The quota matching and account combining happen here, with
 * PiShift's own code, so the web UI only draws what it is given. Settings follow PiShift's until
 * they are edited in the web UI.
 */

import { queryNanoGptBalance, queryOmpUsage } from "../src/main/omp-data";
import { DEFAULT_PERSISTED_SETTINGS } from "../src/shared/defaults";
import type { ProviderLimit, ProviderUsageReport } from "../src/shared/ipc";
import {
  buildCombinedReports,
  normalizeUsageTrackerSettings,
  orderedUsageSections,
  shortenLimitLabel,
  usagePercentOfMax,
  usageTrackerQuotaKey,
  type UsageTrackerQuota,
  type UsageTrackerSettings,
} from "../src/shared/usage-tracker";

export interface UsageItem extends UsageTrackerQuota {
  providerName: string;
  usedPercent: number;
  fillPercent: number;
  tier: "low" | "med" | "high";
  title: string;
  icon?: string;
}

/** One provider account and its quota cards, as the Usage tab draws them. */
export interface UsageSection {
  key: string;
  providerName: string;
  account?: string;
  icon?: string;
  limits: {
    label: string;
    title: string;
    usedPercent: number;
    remaining: number;
    /** Of its ceiling, 0 to 100. */
    fillPercent: number;
    tier: "low" | "med" | "high";
    resetsIn?: string;
  }[];
}

/** Prepaid money left with a provider, which has no quota to fill. */
export interface UsageBalance {
  provider: string;
  usd: number;
  title: string;
}

export interface UsageState {
  settings: UsageTrackerSettings;
  /** What the strip draws. */
  strip: UsageItem[];
  /** Drawn after the strip's quotas. */
  balances: UsageBalance[];
  /** Every available quota, for the settings page. */
  quotas: UsageItem[];
  /** Every account uncombined, in PiShift's order, for the Usage tab. */
  sections: UsageSection[];
  updatedAt: number;
  error?: string;
}

interface Available {
  report: ProviderUsageReport;
  limit: ProviderLimit;
}

/** The saved quota's live counterpart, tolerating combined accounts and renamed windows. */
function match(
  quota: UsageTrackerQuota,
  available: Map<string, Available>,
  combined: boolean,
  taken: Set<string>,
): string | undefined {
  const exact = usageTrackerQuotaKey(quota);
  if (available.has(exact) && !taken.has(exact)) return exact;
  const sameLabel = (label: string): boolean => label === quota.label || label.startsWith(`${quota.label} (`);
  for (const [key, { report, limit }] of available) {
    if (taken.has(key) || report.provider !== quota.provider || !sameLabel(limit.label)) continue;
    if (combined || (report.account ?? "") === (quota.account ?? "")) return key;
  }
  return undefined;
}

function tier(fillPercent: number): "low" | "med" | "high" {
  return fillPercent >= 80 ? "high" : fillPercent >= 50 ? "med" : "low";
}

/** Where the server answers with a provider's icon, if the user gave it one. */
function iconPath(settings: UsageTrackerSettings, provider: string): string | undefined {
  return settings.providerIconUrls[provider] ? `/api/usage/icon?provider=${encodeURIComponent(provider)}` : undefined;
}

export function usageState(
  settings: UsageTrackerSettings,
  reports: ProviderUsageReport[],
  updatedAt: number,
  error?: string,
  balances: UsageBalance[] = [],
): UsageState {
  const effective = settings.combineAccounts
    ? buildCombinedReports(reports, settings.combineAccountsMax ?? 200)
    : reports;
  const available = new Map<string, Available>();
  for (const report of effective) {
    for (const limit of report.limits) {
      const key = usageTrackerQuotaKey({ provider: report.provider, account: report.account, label: limit.label });
      available.set(key, { report, limit });
    }
  }

  const item = (quota: UsageTrackerQuota, { report, limit }: Available): UsageItem => {
    const usedPercent = Math.round(Math.max(0, limit.usedPercent));
    const fillPercent = Math.round(usagePercentOfMax(limit));
    const account = report.account ? ` (${report.account})` : "";
    const resets = limit.resetsIn ? ` · resets in ${limit.resetsIn}` : "";
    return {
      provider: report.provider,
      account: report.account,
      label: limit.label,
      enabled: quota.enabled,
      style: quota.style,
      providerName: report.providerName,
      usedPercent,
      fillPercent,
      tier: tier(fillPercent),
      title: `${report.providerName}${account} · ${limit.label} · ${usedPercent}% used${resets}`,
      icon: iconPath(settings, report.provider),
    };
  };

  const taken = new Set<string>();
  const quotas: UsageItem[] = [];
  for (const quota of settings.quotas) {
    const key = match(quota, available, settings.combineAccounts === true, taken);
    if (!key) continue;
    taken.add(key);
    quotas.push(item(quota, available.get(key)!));
  }
  const strip = settings.enabled ? quotas.filter((quota) => quota.enabled) : [];
  for (const [key, found] of available) {
    if (taken.has(key)) continue;
    const quota = { provider: found.report.provider, label: found.limit.label, enabled: false, style: "bar" as const };
    quotas.push(item(quota, found));
  }
  const sections = orderedUsageSections(reports, settings.modalOrder).map(({ key, rep, limits }): UsageSection => ({
    key,
    providerName: rep.providerName,
    account: rep.account,
    icon: iconPath(settings, rep.provider),
    limits: limits.map((limit) => {
      const fillPercent = Math.round(usagePercentOfMax(limit));
      return {
        label: shortenLimitLabel(limit.label),
        title: limit.label,
        usedPercent: limit.usedPercent,
        remaining: Math.max(0, (limit.maxPercent ?? 100) - limit.usedPercent),
        fillPercent,
        tier: tier(fillPercent),
        resetsIn: limit.resetsIn,
      };
    }),
  }));
  return { settings, strip, balances: settings.enabled ? balances : [], quotas, sections, updatedAt, error };
}

export interface UsageSettingsStore {
  /** Undefined until the settings were edited in the web UI. */
  usage(): unknown;
  setUsage(settings: UsageTrackerSettings): void;
}

export class Usage {
  private reports: ProviderUsageReport[] = [];
  private balances: UsageBalance[] = [];
  private updatedAt = 0;
  private error?: string;
  private inFlight?: Promise<void>;

  constructor(
    private readonly store: UsageSettingsStore,
    /** PiShift's own settings, followed until the web UI saves some. */
    private readonly inherited: () => unknown,
  ) {}

  settings(): UsageTrackerSettings {
    return normalizeUsageTrackerSettings(
      this.store.usage() ?? this.inherited() ?? DEFAULT_PERSISTED_SETTINGS.usageTracker,
    );
  }

  async state(force = false): Promise<UsageState> {
    const settings = this.settings();
    const age = Date.now() - this.updatedAt;
    const stale = !this.updatedAt || (settings.refreshIntervalMs !== null && age >= settings.refreshIntervalMs);
    if (force || stale) await this.refresh();
    return usageState(settings, this.reports, this.updatedAt, this.error, this.balances);
  }

  private refresh(): Promise<void> {
    const balance = queryNanoGptBalance().then(
      (found) => {
        const spendable = found?.spendable === undefined ? "" : ` · $${found.spendable.toFixed(2)} spendable`;
        this.balances = found
          ? [{ provider: "nanogpt", usd: found.usd, title: `NanoGPT balance $${found.usd.toFixed(2)}${spendable}` }]
          : [];
      },
      // NanoGPT can't be asked right now; keep the last figure.
      () => {},
    );
    this.inFlight ??= Promise.all([queryOmpUsage(), balance])
      .then(([reports]) => {
        // omp answers nothing when the query fails; keep the last figures.
        if (reports.some((report) => report.limits.length)) {
          this.reports = reports;
          this.error = undefined;
        } else this.error = "omp reported no usage quotas";
        this.updatedAt = Date.now();
      })
      .finally(() => {
        this.inFlight = undefined;
      });
    return this.inFlight;
  }

  save(value: unknown): Promise<UsageState> {
    // Keys the web UI does not know about (icons, modal order) survive its edits.
    this.store.setUsage(normalizeUsageTrackerSettings({ ...this.settings(), ...(value as object) }));
    return this.state();
  }

  iconUrl(provider: string): string | undefined {
    return this.settings().providerIconUrls[provider];
  }
}
