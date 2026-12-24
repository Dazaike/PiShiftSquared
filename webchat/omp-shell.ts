/**
 * Loaded into each omp the bridge starts (`--extension`). While a command runs, reports its card as
 * omp's terminal draws it on the `webchat.shell` status line: the rows of omp's execution view
 * (chains and loops, what each step took, the one running), the latest output and the time so far.
 *
 * The imports are omp's own modules: the view comes from the running shell itself.
 */

import { stripVTControlCharacters } from "node:util";
import { settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgDisplayShellVisualization } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import {
  attachedShellVisualization,
  defaultShellVizPreferences,
  readShellPresentation,
  restoreShellVisualization,
} from "@oh-my-pi/pi-coding-agent/tools/shell-viz";
import type { ShellTrace } from "@oh-my-pi/pi-wire";
import type { OmpToolResult, ShellRow, ShellView } from "./wire";

const KEY = "webchat.shell";
/** A command over sooner than this is never reported: its card would only flash. */
const TICK_MS = 500;
const OUTPUT_LINES = 10;

interface Event {
  toolCallId?: string;
  toolName?: string;
  args?: { command?: unknown; code?: unknown };
  partialResult?: OmpToolResult;
}

interface Session {
  subscribe?: (listener: (event: Event & { type: string }) => void) => () => void;
}

interface Context {
  hasUI?: boolean;
  ui: { setStatus?: (key: string, text: string | undefined) => void };
}

interface Api {
  on: (event: string, handler: (event: Event, context: Context) => void) => void;
}

interface Running {
  startedAt: number;
  command: string;
  result?: OmpToolResult;
  painting?: boolean;
}

async function rowsOf({ command, result }: Running): Promise<ShellRow[]> {
  const trace = (result?.details as { trace?: ShellTrace } | undefined)?.trace;
  // `eval` has no trace, and a user can turn the shell's off: the code as written then.
  if (trace && cfgDisplayShellVisualization.get(settings)) {
    const source = attachedShellVisualization(trace) ?? (await restoreShellVisualization(trace));
    const rows = source && readShellPresentation(source, defaultShellVizPreferences(), trace).rows;
    if (rows?.length) {
      return rows.map((row) => {
        const vars = row.annotations?.map(({ name, value }) => `‹ ${name} = ${JSON.stringify(value)} ›`) ?? [];
        const note = [row.meta, ...vars].filter(Boolean).join("  ");
        return {
          depth: row.depth,
          text: row.segments.map((segment) => segment.text).join(""),
          ...((row.active || row.segments.some((segment) => segment.active)) && { active: true }),
          ...(row.state === "fail" && { failed: true }),
          ...(note && { note }),
        };
      });
    }
  }
  return command.split("\n").map((text) => ({ depth: 0, text }));
}

export default function webchatShell(omp: Api): void {
  const running = new Map<string, Running>();
  const watched = new WeakSet<Session>();
  let latest: Context | undefined;
  let timer: NodeJS.Timeout | undefined;
  let listening = false;

  const paint = async (id: string, call: Running): Promise<void> => {
    if (call.painting) return;
    call.painting = true;
    try {
      const text = call.result?.content?.map((block) => (block.type === "text" ? block.text : "")).join("") ?? "";
      const lines = stripVTControlCharacters(text).replace(/\s+$/, "").split("\n");
      const view: ShellView = {
        rows: await rowsOf(call),
        ...(text.trim() && { output: lines.slice(-OUTPUT_LINES).join("\n") }),
        ...(lines.length > OUTPUT_LINES && { earlier: lines.length - OUTPUT_LINES }),
        elapsedMs: Date.now() - call.startedAt,
      };
      // Over while it was drawn: the finished card takes its place.
      if (running.get(id) === call) latest?.ui.setStatus?.(KEY, JSON.stringify({ id, view }));
    } catch (error) {
      console.warn(error);
    } finally {
      call.painting = false;
    }
  };

  const note = (name: string, event: Event): void => {
    const id = event.toolCallId;
    if (!id) return;
    if (name === "tool_execution_end") {
      running.delete(id);
    } else if (event.toolName === "bash" || event.toolName === "eval") {
      const call = running.get(id);
      if (call) call.result = event.partialResult ?? call.result;
      else {
        const command = String(event.args?.command ?? event.args?.code ?? "");
        running.set(id, { startedAt: Date.now(), command, result: event.partialResult });
      }
    }
    if (!running.size) {
      clearInterval(timer);
      timer = undefined;
    } else if (!timer) {
      timer = setInterval(() => {
        for (const [key, call] of running) void paint(key, call);
      }, TICK_MS);
      timer.unref?.();
    }
  };

  /** `omp.on` only hears the chat's own session: a subagent's is listened to here. */
  const watch = (): void => {
    for (const ref of AgentRegistry.global().list()) {
      const session = ref.kind === "sub" ? (ref.session as Session | null) : null;
      if (!session?.subscribe || watched.has(session)) continue;
      watched.add(session);
      session.subscribe((event) => {
        if (event.type.startsWith("tool_execution_")) note(event.type, event);
      });
    }
  };

  for (const name of ["session_start", "tool_execution_start", "tool_execution_update", "tool_execution_end"]) {
    omp.on(name, (event, context) => {
      // Only the chat's own session; subagents load extensions too.
      if (!context.hasUI) return;
      latest = context;
      if (!listening) {
        listening = true;
        AgentRegistry.global().onChange(watch);
        watch();
      }
      note(name, event);
    });
  }
}
