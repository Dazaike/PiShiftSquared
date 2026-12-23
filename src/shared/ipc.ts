/** IPC channel names and payload types shared by main, preload and renderer. */

import type { AgentActivity } from "./activity";
import type { PlanMode } from "./plan-mode";
import type {
  PasteMarkerPaint,
  PasteMarkerStyle,
  PasteModeSetting,
} from "./paste-attach";
import type { ToolDensity } from "./tool-summary";
import type { TabLayout, TabRailSide } from "./tab-layout";
export type { TabLayout, TabRailSide } from "./tab-layout";

/** Transcript payloads travel over `CH.transcript*`; the model lives in `./transcript`. */
export type {
  TranscriptEntry,
  TranscriptMarker,
  TranscriptPart,
  TranscriptRow,
  TranscriptSnapshot,
} from "./transcript";

export const CH = {
  ptySpawn: "pty:spawn",
  isAppElevated: "pty:is-app-elevated",
  ptyWrite: "pty:write",
  ptyResize: "pty:resize",
  ptyAck: "pty:ack",
  ptyStalled: "pty:stalled",
  ptyStallCleared: "pty:stall-cleared",
  ptyResumeFlow: "pty:resume-flow",
  ptyKill: "pty:kill",
  ptyData: "pty:data",
  ptyExit: "pty:exit",
  pickDirectory: "app:pick-directory",
  notify: "app:notify",
  saveClipboardImage: "app:save-clipboard-image",
  imagePreview: "app:image-preview",
  saveImageEdit: "app:save-image-edit",
  readClipboardText: "app:read-clipboard-text",
  loadState: "app:load-state",
  saveState: "app:save-state",
  homeDir: "app:home-dir",
  getModels: "app:get-models",
  getProviderUsage: "app:get-provider-usage",
  controlBridgeStatus: "control-bridge:status",
  readControlBridgeStatus: "control-bridge:read-status",
  setChromeColors: "app:set-chrome-colors",
  setTaskbarBusy: "app:set-taskbar-busy",
  windowMinimize: "window:minimize",
  windowMaximizeToggle: "window:maximize-toggle",
  windowClose: "window:close",
  windowIsMaximized: "window:is-maximized",
  windowMaximizedChanged: "window:maximized-changed",
  openPath: "app:open-path",
  showItemInFolder: "app:show-item-in-folder",
  copyText: "app:copy-text",
  quitApp: "app:quit",
  relaunchApp: "app:relaunch",
  dismissCrashRecovery: "app:dismiss-crash-recovery",
  defaultCwd: "app:default-cwd",
  getRecentFolders: "app:get-recent-folders",
  addRecentFolder: "app:add-recent-folder",
  removeRecentFolder: "app:remove-recent-folder",
  clearRecentFolders: "app:clear-recent-folders",
  getRecentChats: "app:get-recent-chats",
  getSessionMessages: "app:get-session-messages",
  getSkillCommands: "app:get-skill-commands",
  getMcpServers: "app:get-mcp-servers",
  getJobActivity: "app:get-job-activity",
  killJob: "app:kill-job",
  openExternal: "app:open-external",
  subscribeTranscript: "transcript:subscribe",
  unsubscribeTranscript: "transcript:unsubscribe",
  transcriptUpdate: "transcript:update",
  transcriptBlob: "transcript:blob",
  planText: "plan:text",
  checkOmpUpdate: "app:check-omp-update",
  performOmpUpdate: "app:perform-omp-update",
  getAppVersion: "app:get-version",
  exportSettings: "app:export-settings",
  importSettings: "app:import-settings",
  detachTab: "app:detach-tab",
} as const;

export interface OmpUpdateCheckResult {
  updateAvailable: boolean;
  currentVersion?: string;
  latestVersion?: string;
  error?: string;
}

export interface OmpUpdateResult {
  success: boolean;
  output?: string;
  error?: string;
}

export type ExportSettingsResult = { canceled: true } | { canceled: false; path: string };

export type ImportSettingsResult =
  | { canceled: true }
  | { canceled: false; error: string }
  | { canceled: false; imported: true };

export type ControlBridgeActivity = AgentActivity;

/** Activities the composer glow (and optionally tab indicators) can be colored by. */
export type GlowActivity = Exclude<ControlBridgeActivity, "idle">;

export const GLOW_ACTIVITIES: readonly GlowActivity[] = [
  "waiting",
  "thinking",
  "responding",
  "reading",
  "editing",
  "running",
  "working",
];

export const GLOW_ACTIVITY_LABELS: Record<GlowActivity, string> = {
  waiting: "Waiting",
  thinking: "Thinking",
  responding: "Responding",
  reading: "Reading",
  editing: "Editing",
  running: "Running command",
  working: "Working",
};

export const DEFAULT_ACTIVITY_COLORS: Record<GlowActivity, string> = {
  waiting: "#ff0059",
  thinking: "#c084fc",
  responding: "#f778d5",
  reading: "#38bdf8",
  editing: "#80ff00",
  running: "#4ade80",
  working: "#7aa2f7",
};

export interface PendingAskOption {
  label: string;
  description?: string;
}

export interface PendingAskQuestion {
  id?: string;
  question: string;
  options: PendingAskOption[];
  multi?: boolean;
  recommended?: number;
  header?: string;
}

export interface PendingAsk {
  toolCallId: string;
  questions: PendingAskQuestion[];
}

export interface TodoTask {
  content: string;
  status: string;
}

export interface TodoPhase {
  name: string;
  tasks: TodoTask[];
}

export interface AsyncJob {
  id: string;
  /** `task` | `bash` | `tool` | `command` as reported by omp; treat as open. */
  type: string;
  /** `running` | `completed` | `failed` | `cancelled` as reported by omp. */
  status: string;
  label: string;
  /** Epoch ms; 0 when omp did not report one. */
  startTime: number;
  /** Model ID (e.g. `anthropic/claude-opus-5` or `gemini-3.7-flash`) if known. */
  model?: string;
  /** Shell command of a `bash` job. Every shell call is a job while it runs; this is what tells a backgrounded one from one still in the foreground. */
  command?: string;
  /** The job's own one-line description, when omp recorded one. */
  intent?: string;
}

export interface JobActivityEvent {
  type: "user_message" | "assistant_message" | "thinking" | "tool_call" | "tool_result" | "raw_log" | "artifact";
  timestamp?: number;
  text?: string;
  toolName?: string;
  toolIntent?: string;
  toolArgs?: Record<string, unknown> | string;
  toolResult?: string;
  isError?: boolean;
}

export interface JobActivityDetails {
  jobId: string;
  label: string;
  type: string;
  status: string;
  startTime: number;
  model?: string;
  artifactMarkdown?: string;
  events: JobActivityEvent[];
  rawLog?: string;
}

export interface GetJobActivityRequest {
  jobId: string;
  label?: string;
  type?: string;
  status?: string;
  startTime?: number;
  cwd?: string | null;
}
export type ControlBridgeStream = { thinking: string; text: string };

/**
 * A tool call in the turn that is running right now. omp only writes a tool
 * call to the transcript when its message is persisted, so without these the
 * chat view shows nothing at all while an edit or a command is executing.
 */
export interface ControlBridgeStep {
  id: string;
  /** omp tool name, e.g. `edit`, `bash`. */
  name: string;
  /** Path, command, or pattern the call is about; null when it has no obvious one. */
  subject: string | null;
  running: boolean;
  isError: boolean;
  /**
   * Tail of the payload being written — the last lines of a file's contents as
   * they stream in. Present only while the call is streaming its arguments;
   * once it completes the transcript owns the real diff.
   */
  preview: string | null;
  /** The call's own one-line description (omp's `intent`), when it supplied one. */
  intent: string | null;
  /** Full command (`bash`) or code (`eval`) being run; first characters only while its arguments still stream. */
  command: string | null;
  /** Tail of the output produced so far, while the call is still running. */
  partial: string | null;
  /** Output of the finished call; null until it ends or when omp's result shape is unreadable. */
  result: string | null;
  durationMs: number | null;
  /** Epoch ms the bridge first saw the call. */
  startedAt: number;
}

export interface KillJobRequest {
  jobId: string;
  sessionId?: string | null;
}
export type ControlBridgeUpdateKind = "session" | "jobs";

export interface ControlBridgeState {
  /** Identifies whether this publication is session telemetry or a job lifecycle update. */
  updateKind: ControlBridgeUpdateKind;
  running: boolean;
  activity: ControlBridgeActivity;
  model: string | null;
  thinkingLevel: string;
  /**
   * Native plan tri-state published by the control-bridge extension.
   * Absent when the running bridge predates the tri-state contract; treat a
   * missing value as "no information" rather than "off".
   */
  planMode?: PlanMode;
  /** null clears a pause; absent on older bridges and on job-only updates. */
  usagePause?: { id: string; message: string } | null;
  ask: PendingAsk | null;
  todo: TodoPhase[] | null;
  /** Absent when the running bridge predates job publishing. */
  jobs?: AsyncJob[];
  pid: number;
  cwd: string | null;
  /** Host session key (`PISHIFT_SESSION_ID` / ITERM_SESSION_ID suffix). */
  sessionId?: string | null;
  /**
   * omp's own session id, naming the on-disk JSONL transcript.
   * Absent when the running bridge predates transcript publishing.
   */
  ompSessionId?: string | null;
  /**
   * Assistant output still being written: independent thinking and text buffers
   * rebuilt from omp's `message_update` deltas. UDP-only and never persisted,
   * so it is absent whenever the renderer falls back to polling the status
   * file, and on a bridge predating streaming.
   */
  stream?: ControlBridgeStream | null;
  /**
   * Tool calls of the current turn, in execution order. Cleared once omp
   * persists the message that owns them, from which point the transcript is
   * authoritative. UDP-only, like `stream`.
   */
  steps?: ControlBridgeStep[];
  /**
   * Counts completed assistant messages. The transcript file lags a message by
   * a moment, so the host uses a change here to re-read it immediately instead
   * of waiting for its poll. UDP-only; absent on an older bridge.
   */
  transcriptTick?: number;
  updatedAt: string;
}

/** Job lifecycle publications must never be applied as terminal session state. */
export function isJobLifecycleUpdate(
  status: Pick<ControlBridgeState, "updateKind">,
): boolean {
  return status.updateKind === "jobs";
}

/** One MCP server omp is configured with, as read from its config files. */
export interface McpServerInfo {
  name: string;
  scope: "project" | "user";
  transport: "stdio" | "http" | "sse" | "unknown";
  /** False when the entry sets `enabled: false` or the user config lists it in `disabledServers`. */
  enabled: boolean;
}

export type InstalledModel = {
  id: string;
  name: string;
  provider: string;
  description?: string;
  reasoning?: boolean;
  /** Supported effort tokens from models.db `thinking.efforts`. */
  thinkingEfforts?: string[];
  thinkingRequiresEffort?: boolean;
  contextWindow?: number;
  maxTokens?: number;
};

export type InstalledModelGroup = {
  provider: string;
  providerName: string;
  models: InstalledModel[];
};

export type ProviderLimit = {
  label: string;
  used: number;
  limit: number;
  remaining: number;
  unit: string;
  usedPercent: number;
  /** Upper bound for `usedPercent` when combining accounts (100 per account, e.g. 200 for 2 combined accounts). Absent means 100. */
  maxPercent?: number;
  resetsIn?: string;
};

export type ProviderUsageReport = {
  provider: string;
  providerName: string;
  status?: string;
  account?: string;
  email?: string;
  orgName?: string;
  planType?: string;
  limits: ProviderLimit[];
  rawText?: string;
};

export type ProviderUsageStat = {
  provider: string;
  totalRequests: number;
  totalInput: number;
  totalOutput: number;
  totalTokens: number;
  totalCost: number;
  lastUsed?: number;
  reports?: ProviderUsageReport[];
};

/**
 * omp session ids are UUIDs (`01a11bb7-4066-75e2-9bd0-df3403f641e0`). Validated before an id
 * is handed to `omp --resume=`; the pattern also guarantees it can never start with `-`.
 */
export const OMP_SESSION_ID = /^[0-9A-Za-z][0-9A-Za-z-]{5,63}$/;

export type SpawnRequest = {
  cwd: string;
  cols: number;
  rows: number;
  /** Resume this omp chat instead of starting a fresh one. Unknown or invalid ids start fresh. */
  resumeSessionId?: string;
  /** Run this session as administrator. Shows a UAC prompt; Windows only. */
  elevated?: boolean;
};

/**
 * `elevated` reports what the session actually runs as (true also when the whole app was started
 * as administrator). `elevationCancelled` means the user declined the UAC prompt.
 */
export type SpawnResult =
  | { id: string; pid: number; elevated: boolean }
  | { error: string; elevationCancelled?: true };

export type PtyData = { id: string; data: string };
export type PtyExit = { id: string; exitCode: number };
export type PtyStall = { id: string; pausedMs: number };
export type PtyStallCleared = { id: string };

export type TabState = {
  cwd: string;
  customTitle?: string;
  colorTag?: string;
  /** omp chat the tab was showing; lets crash recovery / reopen-closed resume it. */
  ompSessionId?: string;
  viewMode?: ViewMode;
};

/** Opens `tab` in a new PiShift window at the given screen position (the drop point of a tab tear-off). */
export type DetachTabRequest = TabState & { x?: number; y?: number };

/** Which kind of window a renderer is, and the tab a secondary window was opened to show. */
export type WindowStartup = { windowKind: "primary" | "secondary"; adopt: TabState | null };

/** Why the previous run is considered to have ended uncleanly. */
export type CrashReason = "unclean-exit" | "renderer-gone";

/** Snapshot of the tabs open when a crash was detected; kept until the user answers the prompt. */
export type CrashRecovery = {
  detectedAt: number;
  reason: CrashReason;
  tabs: TabState[];
  activeIndex: number;
};

export type WindowBounds = { x: number; y: number; width: number; height: number };

import type { ThemeOverrides } from "./theme";
import type { SettingsSectionId, UsageTrackerSettings } from "./usage-tracker";

export type CustomModelConfig = {
  id: string;
  name: string;
  provider: string;
  iconUrl?: string;
  /** Omitted from the switcher. Still shown in Manage Models so it can be unhidden. */
  hidden?: boolean;
};

export interface RecentChatInfo {
  id: string;
  title: string;
  cwd: string;
  updatedAt: string;
  mtime: number;
}

/** One user-authored turn, extracted from a session's on-disk transcript. */
export interface SessionMessage {
  text: string;
  at: number;
}

export type PanelPosition = "top-right" | "center" | "top-center" | "bottom-center";

/** Which renderer a tab shows. The PTY runs in both modes. */
export type ViewMode = "terminal" | "chat";

export type PersistedState = {
  bounds?: WindowBounds;
  ompPath?: string;
  /** Automatically update OMP upon opening the app. */
  autoUpdateOmpOnOpen?: boolean;
  /** Kill leftover omp.exe processes (and their workers) when PiShift closes. */
  killOmpOnClose?: boolean;
  themeName?: string;
  /** User color overrides per theme name; reset by deleting the theme's entry. */
  themeOverrides?: ThemeOverrides;
  fontFamily?: string;
  /** Terminal zoom (xterm font size in px). */
  fontSize?: number;
  /** Rows the terminal advances per wheel detent. */
  scrollSteps?: number;
  /** Chat view zoom (CSS zoom factor). */
  chatZoom?: number;
  /** How a long dock paste is attached; "ask" shows the chooser. */
  pasteMode?: PasteModeSetting;
  /** Composer marker wording for a collapsed paste. */
  pasteMarkerStyle?: PasteMarkerStyle;
  /** Composer marker paint treatment. */
  pasteMarkerPaint?: PasteMarkerPaint;
  /** Flash the marker when a paste lands. */
  pasteMarkerPulse?: boolean;
  favoriteModels?: string[];
  customModels?: CustomModelConfig[];
  showFavoritesOnly?: boolean;
  showUsageInHeader?: boolean;
  /** User overrides for the composer glow color per activity; unset keys fall back to defaults. */
  activityColors?: Partial<Record<GlowActivity, string>>;
  /** Also color tab busy indicators by activity, not just the composer glow. */
  activityColorsOnTabs?: boolean;
  todoPanelVisible?: boolean;
  todoPanelMode?: "overlay" | "docked";
  recentFolders?: string[];
  hideTopButtonLabels?: boolean;
  hideBottomButtonLabels?: boolean;
  collapseTopBarToMenu?: boolean;
  panelPosition?: PanelPosition;
  /** View mode applied to newly created tabs. */
  defaultViewMode?: ViewMode;
  /** How much detail Chat Mode prints for tool activity. */
  toolDensity?: ToolDensity;
  /** Collapse an expanded thinking block once the reply's own text starts arriving. */
  collapseReasoningOnReply?: boolean;
  /** Expand the live reasoning step while the agent is still thinking. */
  autoShowLiveThinking?: boolean;
  /** Compact only: manual tool expansion shows raw payload text, not the card. */
  rawTextOnExpand?: boolean;
  /** Compact only: activity sections (thinking/tool cards) start expanded instead of collapsed. */
  autoExpandActivity?: boolean;
  /** Show live hover thumbnail/content preview popover when hovering inactive tabs. */
  tabPreviews?: boolean;
  /** Surface omp questions as a sheet, OS notification, and chime. Off leaves them answerable in the terminal. */
  showAskPopups?: boolean;
  /** Surface omp plan-review menu as a sheet, chime, and notification. Off leaves it answerable in the terminal. */
  showPlanReviewPopups?: boolean;
  /** Label tabs with the cwd folder name instead of omp's auto-title. Manual renames still win. */
  folderTabNames?: boolean;
  /** Maximise text, border and accent contrast across UI and terminal. */
  highContrast?: boolean;
  /** Presentation of sessions: vertical session rail vs scaled-down compact horizontal strip. */
  tabLayout?: TabLayout;
  /** Vertical rail edge. Ignored while tabLayout is horizontal. */
  tabRailSide?: TabRailSide;
  /** Invisible hover hit width (px) from the collapsed rail. Vertical only. */
  tabRailHoverReachPx?: number;
  splitRatio?: number;
  /** Split layout: "columns" = side by side (default), "rows" = stacked top/bottom. */
  splitOrientation?: "columns" | "rows";
  /** Chime when a session goes from working back to waiting for input. */
  doneSoundEnabled?: boolean;
  /** 0–1 playback volume for the completion chime. */
  doneSoundVolume?: number;
  /** Provider-backed compact quota tracker preferences. */
  usageTracker?: UsageTrackerSettings;
  /** Persisted state of Settings accordion groups. */
  settingsSectionCollapsed?: Partial<Record<SettingsSectionId, boolean>>;
  /** Thinking effort selector presentation: horizontal slider (default), vertical slider, or original list menu. */
  thinkingControlStyle?: ThinkingControlStyle;
  tabs: TabState[];
  activeIndex: number;
  /** Set when the previous run crashed; cleared once the user reopens or dismisses. Never exported. */
  crashRecovery?: CrashRecovery;
};

export type ThinkingControlStyle = "horizontal" | "vertical" | "list";

/** Downscaled preview of an attachment, produced in the main process. */
export type ImagePreview = { dataUrl: string; width: number; height: number };

export const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp)$/i;

/**
 * Wrap user text as a bracketed paste, applying the same normalisation xterm.js
 * applies on its own paste path (`prepareTextForTerminal`): newlines collapse to
 * CR so nothing is submitted implicitly, and ESC is neutered so pasted content
 * can never be interpreted as an escape sequence.
 */
export function bracketPaste(text: string): string {
  const safe = text.replace(/\r?\n/g, "\r").replace(/\x1b/g, "\u241b");
  return `\x1b[200~${safe}\x1b[201~`;
}

/**
 * Quote a filesystem path for omp's paste tokenizer (`tua()`), which splits on
 * unquoted whitespace. An unquoted `C:\a b.png` would arrive as two broken
 * tokens and the whole drop would degrade to plain text.
 */
export function quotePath(p: string): string {
  return /[\s"']/.test(p) ? `"${p.replace(/"/g, '\\"')}"` : p;
}
