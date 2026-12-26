/**
 * Loaded into each omp the bridge starts (`--extension`). Draws the chat exactly as omp's terminal
 * does, for the app's Terminal panel: `/webchat-terminal <columns>` starts it, and the screen then
 * reports on the `webchat.terminal` status line as it changes, only the parts that changed. With
 * `{"agent", "transcript"}` after the width it draws a subagent instead, on a screen of its own.
 *
 * Nothing here imitates the terminal: the welcome card, the transcript replay, the working row and
 * the todo list are omp's own, painted to ANSI rows instead of a tty. The imports are omp's modules,
 * so the theme, the settings and the session are the running ones.
 */

import { statSync } from "node:fs";
import { resolve } from "node:path";

import { settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TranscriptReplica } from "@oh-my-pi/pi-coding-agent/modes/interactive/transcript-replica";
import {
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
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isUserTurnEntry } from "@oh-my-pi/pi-coding-agent/session/transcript/transcript-entry";
import { getLatestTodoPhasesFromEntries } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { createRoot, jsx, resolveChildren, signal } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { setMarkdownLook } from "@oh-my-pi/pi-tui/text/markdown/look";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { VERSION } from "@oh-my-pi/pi-utils/dirs";

/** omp's dock slots above its composer, in the terminal's order. */
const DOCK = [
  "pendingShell",
  "pendingMessages",
  "todo",
  "subagents",
  "btw",
  "report",
  "omfg",
  "cleanse",
  "errorBanner",
  "modelCycle",
  "deferredCommand",
  "progress",
  "ask",
  "status",
  "attachments",
  "editorGap",
  "widgetsAbove",
];

/** The status key the bridge watches. */
const KEY = "webchat.terminal";
/** Rows sent as one part: a growing turn resends its last part, not all of it. */
const CHUNK_ROWS = 100;
/** About how many rows of history are kept; older turns are left out. */
const KEPT_ROWS = 3000;
/** The least time between two paints, and the multiple of a slow paint's own time waited after it. */
const MIN_GAP_MS = 200;
const COST_FACTOR = 4;
/** How often the working row is looked at again while omp works: its clock has no events. */
const TICK_MS = 1000;
/** Cards finish some rows off-thread (a command's presentation): the wait between two looks, and how many. */
const SETTLE_MS = 25;
const SETTLE_ROUNDS = 8;

interface Entry {
  id: string;
  type: string;
  message?: { role?: string; content?: unknown[]; toolCallId?: string };
}

/**
 * Parts a turn from its `ask` calls that still wait for an answer. omp draws nothing in the transcript
 * for a running one (its form sits above omp's composer, which this screen has not), so they are
 * replayed by themselves. Their ids are changed so the replay finds no record of them running.
 */
function splitAsk(turn: Entry[]): { turn: Entry[]; asking: Entry[] } {
  const answered = new Set(turn.flatMap(({ message }) => (message?.role === "toolResult" ? [message.toolCallId] : [])));
  const rest: Entry[] = [];
  const asking: Entry[] = [];
  for (const entry of turn) {
    const content = entry.message?.role === "assistant" ? entry.message.content : undefined;
    const calls: unknown[] = [];
    const others: unknown[] = [];
    for (const block of content ?? []) {
      const { type, name, id } = block as { type?: string; name?: string; id?: string };
      if (type === "toolCall" && name === "ask" && !answered.has(id)) calls.push({ ...(block as object), id: `ask:${id}` });
      else others.push(block);
    }
    if (!calls.length) {
      rest.push(entry);
      continue;
    }
    if (others.length) rest.push({ ...entry, message: { ...entry.message, content: others } });
    const message = { ...entry.message, content: calls, stopReason: "toolUse" };
    asking.push({ ...entry, id: `ask:${entry.id}`, message });
  }
  return { turn: rest, asking };
}

/** The parts of omp's `AgentSession` used here. */
interface Session {
  isStreaming: boolean;
  runStartedAt?: number;
  sessionManager: { getBranch: () => Entry[]; getCwd: () => string };
  extensionRunner?: { getMessageRenderer: (type: string) => unknown };
  getTodoPhases: () => unknown[];
  getAsyncJobSnapshot?: () => { running?: unknown[] } | null;
  activeToolExecutionUpdates: () => readonly { toolCallId: string; partialResult: unknown }[];
  getToolByName: (name: string) => unknown;
  hasBuiltInTool: (name: string) => boolean;
  messages: readonly unknown[];
  modelMentions?: readonly unknown[];
  subscribe?: (listener: (event: Event & { type: string }) => void) => () => void;
  settleInFlightMessagePersistence?: () => Promise<void>;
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

/** omp's startup frame: what is painted around the transcript. */
interface Frame {
  frame: {
    shell: { dock: { views: (order: readonly string[]) => unknown }; transcript: unknown };
    welcomeBlock?: { node: unknown };
    hud: { todo: { phases: { set: (phases: unknown[]) => void } }; status: { row: { set: (row: object | undefined) => void } } };
  };
}

/** omp's own startup frame on a terminal that exists only in memory: the welcome card and the dock. */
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
  return { frame };
}

/** What one panel draws, the chat or a subagent of it, and what its last paint left. */
interface Target {
  /** The subagent's registry ID; the chat itself has none. */
  agent?: string;
  /** The subagent's transcript file: what is drawn once it has no session. */
  transcript?: string;
  /** 0 until the panel asks. */
  columns: number;
  /** The reply being written, which the session does not hold yet. */
  streaming?: Event["message"];
  intent?: string;
  /** When each running call started. */
  started: Map<string, number>;
  /** Finished turns' rows, by their first entry: a turn that did not change is not drawn again. */
  drawn: Map<string, Turn>;
  /** What the bridge holds, by part ID. */
  sent: Map<string, string>;
  order: string;
  timer?: NodeJS.Timeout;
  next: number;
  painting: boolean;
  again: boolean;
  /** The subagent's session being listened to, how to stop, and its catching up. */
  watched?: { session: Session; stop: () => void; ready: Promise<void> };
  /** A finished subagent's transcript as last read, by the file's time and size. */
  read?: { stamp: string; session: Session };
}

function newTarget(agent?: string): Target {
  return { agent, columns: 0, started: new Map(), drawn: new Map(), sent: new Map(), order: "", next: 0, painting: false, again: false };
}

/** Take from a session's event what the session itself does not hold. */
function note(state: Target, name: string, event: Event): void {
  switch (name) {
    case "agent_end":
      state.streaming = undefined;
      state.intent = undefined;
      state.started.clear();
      return;
    case "message_start":
    case "message_update":
      if (event.message?.role === "assistant") state.streaming = event.message;
      return;
    case "message_end":
      if (event.message?.role === "assistant") state.streaming = undefined;
      return;
    case "tool_execution_start": {
      state.started.set(event.toolCallId!, Date.now());
      const stated = event.intent ?? event.args?.i;
      if (typeof stated === "string" && stated) state.intent = stated;
      return;
    }
    case "tool_execution_end":
      state.started.delete(event.toolCallId!);
  }
}

/** A finished subagent as a session that does nothing more: its transcript, drawn with the chat's tools. */
async function fromTranscript(file: string, main: Session): Promise<Session> {
  // Opened to read: nothing is written, claimed or noted as the last session.
  const sessionManager = await SessionManager.open(file, undefined, undefined, { suppressBreadcrumb: true, throwIfMissing: true });
  const branch = sessionManager.getBranch();
  const todos = getLatestTodoPhasesFromEntries(branch);
  return {
    isStreaming: false,
    sessionManager,
    messages: branch.flatMap((entry) => (entry.type === "message" ? [entry.message] : [])),
    modelMentions: [],
    extensionRunner: main.extensionRunner,
    getToolByName: (name) => main.getToolByName(name),
    hasBuiltInTool: (name) => main.hasBuiltInTool(name),
    getTodoPhases: () => todos,
    activeToolExecutionUpdates: () => [],
  };
}

export default function webchatTerminal(omp: Api): void {
  let latest: Context | undefined;
  let terminal: Promise<Frame> | undefined;
  let ticker: NodeJS.Timeout | undefined;
  let unsubscribe: (() => void) | undefined;
  const chat = newTarget();
  /** By agent ID, the chat's own under "". */
  const targets = new Map<string, Target>([["", chat]]);

  const environment = () => staticEnvironment(currentTheme(), { now: Date.now(), reduceMotion: true, spinnerInterval: 0, hyperlinks: false });

  /**
   * One turn of the transcript, through the history replay and block presenters omp's terminal uses.
   * `asking` draws calls that wait on the user: opened out, and neither run nor sealed.
   */
  const replay = (ui: Frame, current: Session, state: Target, entries: unknown[], live: boolean, asking = false): Replay => {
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
    if (asking) replica.expanded.set(true);
    else if (live) {
      // The calls still running, with the output they have so far.
      const updates = current.activeToolExecutionUpdates();
      for (const [id, card] of pending) {
        card.setExecutionStarted(id, state.started.get(id));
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
          const painted: string[] = renderBlock(block.node, state.columns, { env }).rows;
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

  /** The live rows under the transcript: the working row and the todo list. */
  const dock = (ui: Frame, current: Session, state: Target): string[] => {
    ui.frame.hud.todo.phases.set(current.getTodoPhases());
    ui.frame.hud.status.row.set(
      current.isStreaming
        ? { kind: "working", spec: { label: state.intent ?? "Working…", startedAt: current.runStartedAt ?? Date.now() } }
        : undefined,
    );
    const env = environment();
    return createRoot((dispose: () => void) => {
      try {
        // Without the composer box and status line: the app's own input sits beside the panel.
        return resolveChildren(() => jsx("col", { children: ui.frame.shell.dock.views(DOCK) }))().flatMap(
          (node: unknown) => renderBlock(node, state.columns, { env }).rows,
        );
      } finally {
        dispose();
      }
    });
  };

  const unwatch = (state: Target): void => {
    if (!state.watched) return;
    state.watched.stop();
    state.watched = undefined;
    state.streaming = undefined;
    state.intent = undefined;
    state.started.clear();
  };

  /** Listen to a subagent's session: `omp.on` only hears the chat's own. */
  const watch = (state: Target, session: Session): Promise<void> => {
    if (state.watched?.session === session) return state.watched.ready;
    unwatch(state);
    const stop = session.subscribe!((event) => {
      note(state, event.type, event);
      schedule(state);
    });
    // One on a worker thread sends its transcript only once listened to: this waits for it.
    const ready = session.settleInFlightMessagePersistence?.() ?? Promise.resolve();
    state.watched = { session, stop, ready };
    return ready;
  };

  /** The session `state` draws: the chat's, a subagent's, or a finished subagent's as saved. */
  const source = async (state: Target, main: Session): Promise<Session> => {
    if (!state.agent) return main;
    let ref = AgentRegistry.global().get(state.agent);
    // The registry is the process's: after `/new`, the name may be another chat's agent.
    if (ref?.sessionFile && state.transcript && resolve(ref.sessionFile) !== resolve(state.transcript)) ref = undefined;
    if (ref?.session) {
      state.read = undefined;
      await watch(state, ref.session);
      return ref.session;
    }
    // Parked, finished or from before this omp: read, never revived.
    unwatch(state);
    const file = state.transcript ?? ref?.sessionFile;
    if (!file) throw new Error(`No transcript for agent ${state.agent}`);
    const { mtimeMs, size } = statSync(file);
    const stamp = `${mtimeMs}:${size}`;
    if (state.read?.stamp !== stamp) state.read = { stamp, session: await fromTranscript(file, main) };
    return state.read.session;
  };

  /** Every part of a target's screen, top to bottom. */
  const screen = async (state: Target): Promise<Part[] | undefined> => {
    const main: Session | null | undefined = AgentRegistry.global().get("Main")?.session;
    if (!main) return undefined;
    terminal ??= createFrame(main);
    const ui = await terminal;
    const current = await source(state, main);
    const { columns, streaming, drawn } = state;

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
    /** The waiting form, drawn under the turn that asks it. */
    let asked: Turn | undefined;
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
          const split = live ? splitAsk(turn) : undefined;
          const view = replay(ui, current, state, split?.turn ?? turn, live);
          known = { sig, rows: view.paint() };
          fresh.push({ view, known });
          if (!live) drawn.set(id, known);
          if (split?.asking.length) {
            const form = replay(ui, current, state, split.asking, true, true);
            asked = { sig, rows: form.paint() };
            fresh.push({ view: form, known: asked });
          }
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
    // The welcome card is omp's own start, not a subagent's.
    const welcome = state.agent ? undefined : ui.frame.welcomeBlock;
    if (index >= 0) parts.push({ id: "earlier", text: `\x1b[2m … ${index + 1} earlier turns not shown\x1b[0m` });
    else if (welcome) parts.push({ id: "welcome", text: renderBlock(welcome.node, columns, { env: environment() }).rows.join("\n") });
    parts.push(...history);
    if (asked) parts.push({ id: "ask", text: ["", ...asked.rows].join("\n") });
    parts.push({ id: "dock", text: dock(ui, current, state).join("\n") });
    return parts;
  };

  const publish = (state: Target, cols: number, report: object): void =>
    latest?.ui.setStatus?.(KEY, JSON.stringify({ agent: state.agent, cols, ...report }));

  const paint = async (state: Target): Promise<void> => {
    if (state.painting) {
      state.again = true;
      return;
    }
    state.painting = true;
    try {
      do {
        state.again = false;
        const width = state.columns;
        if (!width) return;
        const at = performance.now();
        const parts = await screen(state);
        state.next = Date.now() + Math.max(MIN_GAP_MS, COST_FACTOR * (performance.now() - at));
        if (!parts) return;
        // Resized while it was painted: the rows are of two widths.
        if (width !== state.columns) {
          state.again = true;
          continue;
        }
        const changed: Record<string, string> = {};
        for (const { id, text } of parts) if (state.sent.get(id) !== text) changed[id] = text;
        const ids = parts.map((part) => part.id);
        const joined = ids.join(" ");
        if (joined === state.order && Object.keys(changed).length === 0) continue;
        const reset = state.order === "";
        state.order = joined;
        state.sent.clear();
        for (const { id, text } of parts) state.sent.set(id, text);
        publish(state, width, { order: ids, changed, reset });
      } while (state.again);
    } catch (error) {
      console.warn(error);
      publish(state, state.columns, { error: error instanceof Error ? error.message : String(error) });
    } finally {
      state.painting = false;
    }
  };

  const schedule = (state: Target): void => {
    if (!state.columns || state.timer) return;
    state.timer = setTimeout(
      () => {
        state.timer = undefined;
        void paint(state);
      },
      Math.max(0, state.next - Date.now()),
    );
    state.timer.unref?.();
  };

  const forget = (state: Target): void => {
    state.drawn.clear();
    state.sent.clear();
    state.order = "";
  };

  /** Whether a target's screen can change with no event to say so. */
  const working = (state: Target): boolean => {
    if (!state.agent) return AgentRegistry.global().get("Main")?.session?.isStreaming === true;
    // The working row counts the seconds; one run elsewhere only grows its transcript.
    return state.watched ? state.watched.session.isStreaming : AgentRegistry.global().get(state.agent)?.status === "running";
  };

  const on = (name: string, handle?: () => void): void => {
    omp.on(name, (event, context) => {
      // Only the chat's own session; subagents load extensions too.
      if (!context.hasUI) return;
      latest = context;
      note(chat, name, event);
      handle?.();
      schedule(chat);
    });
  };

  on("session_start");
  on("session_switch", () => {
    // The other targets were the previous session's subagents.
    for (const state of targets.values()) {
      if (state === chat) continue;
      unwatch(state);
      clearTimeout(state.timer);
      state.columns = 0;
      targets.delete(state.agent!);
    }
    forget(chat);
  });
  on("session_tree");
  on("session_compact", () => forget(chat));
  on("agent_start");
  on("turn_end");
  on("agent_end");
  on("message_start");
  on("message_update");
  on("message_end");
  on("tool_execution_start");
  on("tool_execution_update");
  on("tool_execution_end");

  omp.registerCommand("webchat-terminal", {
    description: "Draw the chat or a subagent as the terminal does (used by the web app)",
    handler: async (args, context) => {
      // `<columns>` for the chat, `<columns> {"agent", "transcript"}` for a subagent.
      const match = /^\s*(\d+)(?:\s+(\{.*\}))?\s*$/.exec(args);
      const wanted = Number(match?.[1]);
      if (!match || wanted <= 0) return;
      latest = context;
      let state = chat;
      if (match[2]) {
        const asked = JSON.parse(match[2]) as { agent: string; transcript?: string };
        const known = targets.get(asked.agent);
        if (known) state = known;
        else targets.set(asked.agent, (state = newTarget(asked.agent)));
        state.transcript = asked.transcript;
      }
      state.columns = wanted;
      forget(state);
      ticker ??= setInterval(() => {
        for (const each of targets.values()) if (working(each)) schedule(each);
      }, TICK_MS);
      ticker.unref?.();
      // A subagent parked or revived changes where its screen comes from.
      unsubscribe ??= AgentRegistry.global().onChange(({ ref }) => {
        const changed = targets.get(ref.id);
        if (changed) schedule(changed);
      });
      await paint(state);
    },
  });
}
