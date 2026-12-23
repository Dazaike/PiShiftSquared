/**
 * Loaded into each omp the bridge starts (`--extension`). Draws the chat exactly as omp's terminal
 * does, for the app's Terminal panel: `/webchat-terminal <columns>` starts it, and the screen then
 * reports on the `webchat.terminal` status line as it changes, only the parts that changed.
 *
 * Nothing here imitates the terminal: the welcome card, the transcript replay, the composer and its
 * status line are omp's own, painted to ANSI rows instead of a tty. The imports are omp's modules,
 * so the theme, the settings and the session are the running ones.
 */

import { settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { composerBorderColor } from "@oh-my-pi/pi-coding-agent/modes/interactive/border-color";
import { SessionStatusLine } from "@oh-my-pi/pi-coding-agent/modes/interactive/status-line";
import { TranscriptReplica } from "@oh-my-pi/pi-coding-agent/modes/interactive/transcript-replica";
import {
  cfgComposerBar,
  cfgComposerShape,
  cfgDisplayRequestStatusDelaySeconds,
  cfgDisplayShellVisualization,
  cfgDisplayToolActivity,
  cfgStartupQuiet,
  cfgTuiCodeFrame,
  cfgTuiColorfulMarkdown,
  cfgTuiRenderMermaid,
  cfgTuiShowLinkUrl,
  themePreferences,
  usageItems,
} from "@oh-my-pi/pi-coding-agent/modes/settings";
import { beginStartupComposer } from "@oh-my-pi/pi-coding-agent/modes/startup-composer";
import { takeStartupComposerLease } from "@oh-my-pi/pi-coding-agent/modes/startup-frame";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { cfgExpandThinkingBlocks, cfgHideThinkingBlock, cfgProseOnlyThinking } from "@oh-my-pi/pi-coding-agent/session/settings";
import { isUserTurnEntry } from "@oh-my-pi/pi-coding-agent/session/transcript/transcript-entry";
import { createRoot, jsx, resolveChildren, signal } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { setMarkdownLook } from "@oh-my-pi/pi-tui/text/markdown/look";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { VERSION } from "@oh-my-pi/pi-utils/dirs";

/** The status key the bridge watches. */
const KEY = "webchat.terminal";
/** Rows sent as one part: a growing turn resends its last part, not all of it. */
const CHUNK_ROWS = 100;
/** About how many rows of history are kept; older turns are left out. */
const KEPT_ROWS = 3000;
/** The least time between two paints, and the multiple of a slow paint's own time waited after it. */
const MIN_GAP_MS = 200;
const COST_FACTOR = 4;
/** How often the status line and the working row are looked at again: their clocks have no events. */
const TICK_MS = 1000;
/** And how long an idle chat is left alone: only its status line can change then. */
const IDLE_REPAINT_MS = 10_000;
/** Cards finish some rows off-thread (a command's presentation): the wait between two looks, and how many. */
const SETTLE_MS = 25;
const SETTLE_ROUNDS = 8;

interface Entry {
  id: string;
  type: string;
  message?: { role?: string };
}

/** The parts of omp's `AgentSession` used here. */
interface Session {
  isStreaming: boolean;
  runStartedAt?: number;
  sessionName?: string;
  thinkingLevel?: string;
  sessionManager: { getBranch: () => Entry[]; getCwd: () => string };
  extensionRunner?: { getMessageRenderer: (type: string) => unknown };
  getPlanModeState: () => { enabled?: boolean } | undefined;
  getTodoPhases: () => unknown[];
  getAsyncJobSnapshot?: () => { running?: unknown[] } | null;
  activeToolExecutionUpdates: () => readonly { toolCallId: string; partialResult: unknown }[];
}

/** A tool card of the replay that still waits for its result. */
interface Pending {
  setExecutionStarted: (id: string, at?: number) => void;
  updateResult: (result: unknown, partial: boolean, id: string) => void;
  seal: () => void;
}

interface Block {
  node: unknown;
  spacedBelow: boolean;
  compact: () => boolean;
}

interface Context {
  hasUI?: boolean;
  ui: { setStatus?: (key: string, text: string | undefined) => void };
}

interface Event {
  message?: { role?: string; stopReason?: string; timestamp?: number };
  toolCallId?: string;
  intent?: string;
  args?: { i?: unknown };
}

interface Api {
  on: (event: string, handler: (event: Event, context: Context) => void) => void;
  registerCommand: (name: string, command: { description: string; handler: (args: string, context: Context) => Promise<void> }) => void;
}

interface Part {
  id: string;
  text: string;
}

/** A turn as last painted. `parts` is filled once its rows are final. */
interface Turn {
  sig: string;
  rows: string[];
  parts?: Part[];
}

/** A replayed turn: `paint` gives its rows as its cards stand now. */
interface Replay {
  paint: () => string[];
  dispose: () => void;
}

/** omp's startup frame and the session's status line on it: what is painted around the transcript. */
interface Frame {
  frame: {
    shell: { dock: { terminalViews: () => unknown }; transcript: unknown };
    welcomeBlock?: { node: unknown };
    composer: { setBorderColor: (color: string) => void };
    hud: { todo: { phases: { set: (phases: unknown[]) => void } }; status: { row: { set: (row: object | undefined) => void } } };
  };
  statusLine: { setModes: (modes: { plan: boolean }) => void };
}

/** omp's own startup frame on a terminal that exists only in memory: the welcome card, the composer and its status line. */
async function createFrame(current: Session): Promise<Frame> {
  const theme = themePreferences(settings);
  // No tty tells the theme what it can show; the panel draws every colour.
  const colorterm = process.env.COLORTERM;
  process.env.COLORTERM = "truecolor";
  try {
    beginStartupComposer({
      driver: memoryTerminal({ columns: 120, rows: 40 }).options,
      cache: false,
      version: VERSION,
      cwd: current.sessionManager.getCwd(),
      appearance: "dark",
      preferences: { composerShape: cfgComposerShape.get(settings), quiet: cfgStartupQuiet.get(settings) },
      theme: { symbolPreset: theme.symbolPreset, colorBlindMode: theme.colorBlindMode, darkTheme: theme.dark, lightTheme: theme.light },
    });
  } finally {
    if (colorterm === undefined) delete process.env.COLORTERM;
    else process.env.COLORTERM = colorterm;
  }
  const lease = takeStartupComposerLease();
  if (!lease) throw new Error("omp made no terminal frame");
  await lease.ready;
  // Painted here on demand: nothing needs its render loop.
  await lease.frame.shell.stop();
  const frame = lease.frame;
  frame.welcome.skipIntro();
  setMarkdownLook({
    colorful: cfgTuiColorfulMarkdown.get(settings),
    mermaid: cfgTuiRenderMermaid.get(settings),
    linkUrls: cfgTuiShowLinkUrl.get(settings),
    codeFrame: cfgTuiCodeFrame.get(settings),
  });
  const statusLine = new SessionStatusLine(current, {});
  frame.setStatusLine(statusLine, { actions: {}, rate: () => statusLine.composerRate(), bar: signal(cfgComposerBar.get(settings)) });
  return { frame, statusLine };
}

export default function webchatTerminal(omp: Api): void {
  let columns = 0;
  let latest: Context | undefined;
  let terminal: Promise<Frame> | undefined;
  /** The reply being written, which the session does not hold yet. */
  let streaming: Event["message"];
  let intent: string | undefined;
  const started = new Map<string, number>();
  /** Finished turns' rows, by their first entry: a turn that did not change is not drawn again. */
  const drawn = new Map<string, Turn>();
  /** What the bridge holds, by part ID. */
  const sent = new Map<string, string>();
  let order = "";
  let timer: NodeJS.Timeout | undefined;
  let ticker: NodeJS.Timeout | undefined;
  let next = 0;
  let painted = 0;
  let painting = false;
  let again = false;

  const environment = () => staticEnvironment(currentTheme(), { now: Date.now(), reduceMotion: true, spinnerInterval: 0, hyperlinks: false });

  /** One turn of the transcript, through the history replay and block presenters omp's terminal uses. */
  const replay = (ui: Frame, current: Session, entries: unknown[], live: boolean): Replay => {
    const helpers = new UiHelpers({});
    const display = {
      toolOutputExpanded: signal(false),
      toolActivity: signal(cfgDisplayToolActivity.get(settings)),
      hideThinking: signal(cfgHideThinkingBlock.get(settings)),
      proseOnlyThinking: signal(cfgProseOnlyThinking.get(settings)),
      expandThinkingBlocks: signal(cfgExpandThinkingBlocks.get(settings)),
      showImages: signal(false),
      renderSvg: signal(false),
      renderEmbeds: signal(false),
      figureCell: signal(undefined),
      figureRows: signal(undefined),
      tableCharts: () => true,
      shellVisualization: signal(cfgDisplayShellVisualization.get(settings)),
      mcpMarkdown: signal(false),
      readPreview: signal(true),
      usageItems: signal(usageItems(settings)),
      requestDelayMs: signal(cfgDisplayRequestStatusDelaySeconds.get(settings) * 1000),
    };
    const messages = {
      expanded: () => false,
      activityVisible: () => true,
      advisorCollapsedLines: () => 0,
      renderer: (type: string) => current.extensionRunner?.getMessageRenderer(type),
      onRenderError: () => {},
      imageLinks: () => undefined,
      audioFile: () => undefined,
      skillPath: () => undefined,
      actions: () => false,
      hour12: () => undefined,
      promptZones: () => false,
      magicKeywords: () => [],
    };
    const mode = {
      viewSession: current,
      settings,
      statusLine: { refresh: () => {} },
      updateEditorBorderColor: () => {},
      toolActivity: display.toolActivity(),
      shell: { native: () => false },
    };
    let pending = new Map<string, Pending>();
    const replica = new TranscriptReplica(
      {
        mode,
        shell: ui.frame.shell,
        display,
        messages,
        replaySteps: (target: { pendingTools: Map<string, Pending> }, context: unknown) => {
          pending = target.pendingTools;
          return helpers.replaySteps(target, context);
        },
      },
      entries,
      false,
    );
    if (live) {
      // The calls still running, with the output they have so far.
      const updates = current.activeToolExecutionUpdates();
      for (const [id, card] of pending) {
        card.setExecutionStarted(id, started.get(id));
        const update = updates.find((entry) => entry.toolCallId === id);
        if (update) card.updateResult(update.partialResult, true, id);
      }
    } else for (const card of pending.values()) card.seal();
    return {
      paint: () => {
        const rows: string[] = [];
        let previous: Block | undefined;
        const env = environment();
        for (const block of replica.blocks() as Block[]) {
          const painted: string[] = renderBlock(block.node, columns, { env }).rows;
          if (painted.length === 0) continue;
          if (previous && !previous.spacedBelow && !(previous.compact() && block.compact())) rows.push("");
          rows.push(...painted);
          previous = block;
        }
        return rows;
      },
      dispose: () => replica.dispose(),
    };
  };

  /** Paint the fresh turns again until their rows stop changing. */
  const settle = async (turns: { view: Replay; known: Turn }[]): Promise<void> => {
    let still = 0;
    for (let round = 0; round < SETTLE_ROUNDS && still < 2; round++) {
      await Bun.sleep(SETTLE_MS);
      still++;
      for (const { view, known } of turns) {
        const rows = view.paint();
        if (rows.length === known.rows.length && rows.every((row, i) => row === known.rows[i])) continue;
        known.rows = rows;
        still = 0;
      }
    }
  };

  /** The live chrome under the transcript: the working row, the todo list, the composer and its status line. */
  const dock = (ui: Frame, current: Session): string[] => {
    ui.statusLine.setModes({ plan: current.getPlanModeState()?.enabled === true });
    ui.frame.hud.todo.phases.set(current.getTodoPhases());
    ui.frame.hud.status.row.set(
      current.isStreaming
        ? { kind: "working", spec: { label: intent ?? "Working…", startedAt: current.runStartedAt ?? Date.now() } }
        : undefined,
    );
    ui.frame.composer.setBorderColor(
      composerBorderColor({ inputMode: undefined, vimMode: undefined, sessionName: current.sessionName, thinkingLevel: current.thinkingLevel ?? "off" }),
    );
    const env = environment();
    return createRoot((dispose: () => void) => {
      try {
        return resolveChildren(() => jsx("col", { children: ui.frame.shell.dock.terminalViews() }))().flatMap(
          (node: unknown) => renderBlock(node, columns, { env }).rows,
        );
      } finally {
        dispose();
      }
    });
  };

  /** Every part of the screen, top to bottom. */
  const screen = async (): Promise<Part[] | undefined> => {
    const current: Session | null | undefined = AgentRegistry.global().get("Main")?.session;
    if (!current) return undefined;
    terminal ??= createFrame(current);
    const ui = await terminal;

    const turns: Entry[][] = [];
    for (const entry of current.sessionManager.getBranch()) {
      if (turns.length === 0 || isUserTurnEntry(entry)) turns.push([entry]);
      else turns[turns.length - 1]!.push(entry);
    }
    if (streaming) {
      const entry = {
        id: "streaming",
        type: "message",
        timestamp: new Date(streaming.timestamp ?? Date.now()).toISOString(),
        // Unfinished: no turn footer under it yet.
        message: { ...streaming, stopReason: "toolUse" },
      };
      if (turns.length === 0) turns.push([entry]);
      else turns[turns.length - 1]!.push(entry);
    }

    const jobs = current.getAsyncJobSnapshot?.()?.running?.length ?? 0;
    /** The turns to show, newest first, and those replayed for this paint. */
    const shown: { id: string; known: Turn }[] = [];
    const fresh: { view: Replay; known: Turn }[] = [];
    let rowCount = 0;
    let index = turns.length - 1;
    try {
      for (; index >= 0 && rowCount < KEPT_ROWS; index--) {
        const turn = turns[index]!;
        const live = index === turns.length - 1 && (current.isStreaming || streaming !== undefined);
        const id = turn[0]!.id;
        const sig = `${columns}:${turn.length}:${turn[turn.length - 1]!.id}:${jobs}`;
        let known = live ? undefined : drawn.get(id);
        if (known?.sig !== sig) {
          const view = replay(ui, current, turn, live);
          known = { sig, rows: view.paint() };
          fresh.push({ view, known });
          if (!live) drawn.set(id, known);
        }
        shown.push({ id, known });
        rowCount += known.rows.length;
      }
      if (fresh.length) await settle(fresh);
    } finally {
      for (const { view } of fresh) view.dispose();
    }

    const history: Part[] = [];
    for (const { id, known } of shown.reverse()) {
      if (!known.parts) {
        // A blank row parts a turn from what is above it.
        const rows = known.rows.length ? ["", ...known.rows] : [];
        known.parts = [];
        for (let start = 0; start < rows.length; start += CHUNK_ROWS) {
          known.parts.push({ id: `${id}:${start / CHUNK_ROWS}`, text: rows.slice(start, start + CHUNK_ROWS).join("\n") });
        }
      }
      history.push(...known.parts);
    }
    // Turns that dropped off the top, or out of the branch, are not held.
    if (drawn.size > shown.length) {
      const kept = new Set(shown.map((turn) => turn.id));
      for (const id of drawn.keys()) if (!kept.has(id)) drawn.delete(id);
    }

    const parts: Part[] = [];
    const welcome = ui.frame.welcomeBlock;
    if (index >= 0) parts.push({ id: "earlier", text: `\x1b[2m … ${index + 1} earlier turns not shown\x1b[0m` });
    else if (welcome) parts.push({ id: "welcome", text: renderBlock(welcome.node, columns, { env: environment() }).rows.join("\n") });
    parts.push(...history, { id: "dock", text: dock(ui, current).join("\n") });
    return parts;
  };

  const publish = (report: object): void => latest?.ui.setStatus?.(KEY, JSON.stringify({ cols: columns, ...report }));

  const paint = async (): Promise<void> => {
    if (painting) {
      again = true;
      return;
    }
    painting = true;
    try {
      do {
        again = false;
        if (!columns) return;
        const at = performance.now();
        const width = columns;
        const parts = await screen();
        painted = Date.now();
        next = Date.now() + Math.max(MIN_GAP_MS, COST_FACTOR * (performance.now() - at));
        if (!parts) return;
        // Resized while it was painted: the rows are of two widths.
        if (width !== columns) {
          again = true;
          continue;
        }
        const changed: Record<string, string> = {};
        for (const { id, text } of parts) if (sent.get(id) !== text) changed[id] = text;
        const ids = parts.map((part) => part.id);
        const joined = ids.join(" ");
        if (joined === order && Object.keys(changed).length === 0) continue;
        const reset = order === "";
        order = joined;
        sent.clear();
        for (const { id, text } of parts) sent.set(id, text);
        publish({ order: ids, changed, reset });
      } while (again);
    } catch (error) {
      console.warn(error);
      publish({ error: error instanceof Error ? error.message : String(error) });
    } finally {
      painting = false;
    }
  };

  const schedule = (): void => {
    if (!columns || timer) return;
    timer = setTimeout(
      () => {
        timer = undefined;
        void paint();
      },
      Math.max(0, next - Date.now()),
    );
    timer.unref?.();
  };

  const forget = (): void => {
    drawn.clear();
    sent.clear();
    order = "";
  };

  const on = (name: string, handle?: (event: Event) => void): void => {
    omp.on(name, (event, context) => {
      // Only the chat's own session; subagents load extensions too.
      if (!context.hasUI) return;
      latest = context;
      handle?.(event);
      schedule();
    });
  };

  on("session_start");
  on("session_switch", forget);
  on("session_tree");
  on("session_compact", forget);
  on("agent_start");
  on("turn_end");
  on("agent_end", () => {
    streaming = undefined;
    intent = undefined;
    started.clear();
  });
  for (const name of ["message_start", "message_update"]) {
    on(name, ({ message }) => {
      if (message?.role === "assistant") streaming = message;
    });
  }
  on("message_end", ({ message }) => {
    if (message?.role === "assistant") streaming = undefined;
  });
  on("tool_execution_start", (event) => {
    started.set(event.toolCallId!, Date.now());
    const stated = event.intent ?? event.args?.i;
    if (typeof stated === "string" && stated) intent = stated;
  });
  on("tool_execution_update");
  on("tool_execution_end", (event) => started.delete(event.toolCallId!));

  omp.registerCommand("webchat-terminal", {
    description: "Draw the chat as the terminal does (used by the web app)",
    handler: async (args, context) => {
      const wanted = Number(args.trim());
      if (!Number.isInteger(wanted) || wanted <= 0) return;
      latest = context;
      columns = wanted;
      forget();
      ticker ??= setInterval(() => {
        // The working row counts the seconds; an idle chat has next to nothing to repaint.
        if (AgentRegistry.global().get("Main")?.session?.isStreaming || Date.now() - painted >= IDLE_REPAINT_MS) schedule();
      }, TICK_MS);
      ticker.unref?.();
      await paint();
    },
  });
}
