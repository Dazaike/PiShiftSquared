/**
 * Loaded into each omp the bridge starts (`--extension`). Reports omp's background jobs, which
 * include its subagents, and cancels one on request. The bridge hears the report as a status line
 * on the RPC stream and asks for a cancel with `/webchat-cancel-job <id>`.
 *
 * It runs inside omp, so it imports nothing from this repo and reaches omp's API structurally.
 */

/** The status key the bridge watches. */
const KEY = "webchat.jobs";
const INTERVAL_MS = 1000;
const COMMAND_CHARS = 300;

interface Context {
  hasUI?: boolean;
  ui?: { setStatus?: (key: string, text: string | undefined) => void };
  getAsyncJobSnapshot?: (options?: { recentLimit?: number }) => { running?: unknown[]; recent?: unknown[] } | null;
  cancelAsyncJob?: (id: string) => unknown;
}

interface Api {
  on: (event: string, handler: (event: unknown, context: Context) => void) => void;
  registerCommand: (name: string, command: { description: string; handler: (args: string, context: Context) => Promise<void> }) => void;
}

function job(raw: unknown): object | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const { id, type, status, label, startTime, command, intent } = raw as Record<string, unknown>;
  if (typeof id !== "string" || !id) return undefined;
  return {
    id,
    type: typeof type === "string" ? type : "job",
    status: typeof status === "string" ? status : "running",
    label: typeof label === "string" ? label : id,
    startTime: typeof startTime === "number" ? startTime : 0,
    command: typeof command === "string" ? command.slice(0, COMMAND_CHARS) : undefined,
    intent: typeof intent === "string" && intent ? intent : undefined,
  };
}

export default function webchatJobs(omp: Api): void {
  let latest: Context | undefined;
  let sent = "[]";
  let timer: ReturnType<typeof setInterval> | undefined;

  const publish = (context: Context | undefined): void => {
    const snapshot = context?.getAsyncJobSnapshot?.({ recentLimit: 8 });
    // No snapshot means the registry isn't there for a moment, not that there are no jobs.
    if (!snapshot || !context?.ui?.setStatus) return;
    const text = JSON.stringify([...(snapshot.running ?? []), ...(snapshot.recent ?? [])].map(job).filter(Boolean));
    if (text === sent) return;
    sent = text;
    context.ui.setStatus(KEY, text);
  };

  const watch = (_event: unknown, context: Context): void => {
    latest = context;
    publish(context);
    if (timer) return;
    // A job can end while no turn is running, with no event to say so.
    timer = setInterval(() => publish(latest), INTERVAL_MS);
    timer.unref?.();
  };

  for (const event of ["session_start", "session_switch", "agent_start", "tool_execution_start", "tool_execution_end", "agent_end"]) {
    omp.on(event, watch);
  }

  omp.registerCommand("webchat-cancel-job", {
    description: "Cancel a background job (used by the web app)",
    handler: async (args, context) => {
      const id = args.trim();
      if (!id) return;
      await context.cancelAsyncJob?.(id);
      publish(context);
    },
  });
}
