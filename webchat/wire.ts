/** Wire shapes: OpenCode v2.6.6 on the UI side, omp 19.x RPC and transcripts on the other. */

export interface Tokens {
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
}

export interface ModelRef {
  id: string;
  providerID: string;
  variant?: string;
}

export interface SessionError {
  type: string;
  message: string;
}

export type AgentId = "build" | "plan";
export type Outcome = "succeeded" | "failed" | "interrupted";
export type Delivery = "steer" | "queue";
export type Finish = "stop" | "length" | "tool-calls" | "content-filter" | "error" | "unknown";
export type Metadata = Record<string, unknown>;

export interface Location {
  directory: string;
}

export interface SessionInfo {
  id: string;
  projectID: string;
  /** The chat a subagent's chat belongs to. */
  parentID?: string;
  title?: string;
  cost: number;
  tokens: Tokens;
  time: { created: number; updated: number; busy?: number; idle?: number; archived?: number };
  location: Location;
  agent?: AgentId;
  model?: ModelRef;
  outcome?: Outcome;
  /** An undo not yet committed: `messageID` and everything after it is hidden. */
  revert?: { messageID: string };
}

export type ToolContent = { type: "text"; text: string } | { type: "file"; uri: string; mime: string; name?: string };

export type ToolState =
  | { status: "streaming"; input: string }
  | { status: "running"; input: Metadata; metadata: Metadata }
  | { status: "completed"; input: Metadata; content: ToolContent[]; metadata?: Metadata }
  | { status: "error"; input: Metadata; error: SessionError; content?: ToolContent[]; metadata?: Metadata };

export interface ToolPart {
  type: "tool";
  id: string;
  name: string;
  executed?: boolean;
  time: { created: number; ran?: number; completed?: number };
  state: ToolState;
}

export interface TextPart {
  type: "text";
  text: string;
}

export interface ReasoningPart {
  type: "reasoning";
  text: string;
  time?: { created: number; completed?: number };
}

export type AssistantPart = TextPart | ReasoningPart | ToolPart;

export interface FileAttachment {
  data: string;
  mime: string;
  source: { type: "inline" } | { type: "uri"; uri: string };
  name?: string;
  description?: string;
  mention?: unknown;
}

export interface UserPayload {
  text: string;
  files?: FileAttachment[];
  agents?: unknown[];
  skills?: unknown[];
  metadata?: Metadata;
}

export interface InboxItem {
  id: string;
  sessionID: string;
  time: { created: number };
  type: "user";
  payload: UserPayload;
  delivery: Delivery;
}

export interface UserMessage {
  id: string;
  type: "user";
  time: { created: number };
  text: string;
  files?: FileAttachment[];
  agents?: unknown[];
  skills?: unknown[];
  metadata?: Metadata;
}

export interface AssistantMessage {
  id: string;
  type: "assistant";
  agent: string;
  model: ModelRef;
  content: AssistantPart[];
  time: { created: number; firstToken?: number; streamed?: number; completed?: number };
  finish?: Finish;
  cost?: number;
  tokens?: Tokens;
  error?: SessionError;
  retry?: { attempt: number; at: number; error: SessionError };
}

export interface ShellOutput {
  output: string;
  cursor: number;
  size: number;
  truncated: boolean;
}

export interface ShellInfo {
  id: string;
  status: "running" | "exited" | "timeout" | "killed";
  command: string;
  cwd: string;
  shell: string;
  file: string;
  exit?: number;
  metadata: Metadata;
  time: { started: number; completed?: number };
}

export type Message =
  | UserMessage
  | AssistantMessage
  | { id: string; type: "idle"; time: { created: number }; outcome: Outcome; error?: SessionError }
  | { id: string; type: "agent-switched"; time: { created: number }; agent: string; previous?: string }
  | { id: string; type: "model-switched"; time: { created: number }; model: ModelRef; previous?: ModelRef }
  | { id: string; type: "synthetic"; time: { created: number }; text: string; description?: string }
  | {
      id: string;
      type: "shell";
      time: { created: number; completed?: number };
      shellID: string;
      command: string;
      status: ShellInfo["status"];
      exit?: number;
      output?: ShellOutput;
    }
  | {
      id: string;
      type: "compaction";
      time: { created: number };
      status: "running" | "completed" | "failed";
      reason: "auto" | "manual";
      summary?: string;
      context?: CompactionContext;
      error?: SessionError;
    };

/** Tokens in the model's context before a compaction, and after it. */
export interface CompactionContext {
  before: number;
  after: number;
}

export interface PermissionRequest {
  id: string;
  sessionID: string;
  action: string;
  resources: string[];
  save?: string[];
  metadata?: Metadata;
  source?: { type: "tool"; messageID: string; id: string };
  message?: string;
}

export interface FormOption {
  value: string;
  label: string;
  description?: string;
}

export interface FormField {
  key: string;
  type: "string" | "number" | "boolean" | "multiselect";
  title?: string;
  description?: string;
  required?: boolean;
  options?: FormOption[];
  custom?: boolean;
  default?: string | number | boolean | string[];
  placeholder?: string;
  minimum?: number;
  maximum?: number;
}

export interface FormInfo {
  id: string;
  sessionID: string;
  title: string;
  metadata?: Metadata;
  fields: FormField[];
}

export type FormAnswer = Record<string, string | number | boolean | string[]>;

export interface FormRecord {
  form: FormInfo;
  state: { status: "pending" } | { status: "answered"; answer: FormAnswer } | { status: "cancelled" };
}

export interface FileDiff {
  file: string;
  patch: string;
  additions: number;
  deletions: number;
  status: "added" | "deleted" | "modified";
}

interface StepRef {
  sessionID: string;
  assistantMessageID: string;
}
interface Ordinal extends StepRef {
  ordinal: number;
}
interface ToolRef extends StepRef {
  id: string;
}
interface SessionRef {
  sessionID: string;
}

export interface EventData {
  "session.created": SessionRef & {
    projectID: string;
    parentID?: string;
    location: Location;
    slug: string;
    version: string;
    title?: string;
    agent?: AgentId;
    model?: ModelRef;
  };
  "session.renamed": SessionRef & { title: string };
  "session.deleted": SessionRef;
  "session.archived": SessionRef;
  "session.unarchived": SessionRef;
  "session.revert.staged": SessionRef & { revert: { messageID: string } };
  "session.revert.cleared": SessionRef;
  /** `to` and everything after it is gone. */
  "session.revert.committed": SessionRef & { to: string };
  "session.agent.selected": SessionRef & { agent: AgentId; previous?: AgentId };
  "session.model.selected": SessionRef & { model: ModelRef; previous?: ModelRef };
  "session.usage.updated": SessionRef & { cost: number; tokens: Tokens };
  "session.inbox.enqueued": SessionRef & {
    inboxID: string;
    item: { type: "user"; payload: UserPayload; delivery: Delivery };
  };
  "session.inbox.delivered": SessionRef & { inboxID: string };
  "session.inbox.cancelled": SessionRef & { inboxID: string };
  "session.inbox.delivery.changed": SessionRef & { inboxID: string; delivery: Delivery };
  "session.execution.started": SessionRef;
  "session.execution.succeeded": SessionRef;
  "session.execution.failed": SessionRef & { error: SessionError };
  "session.execution.interrupted": SessionRef & { reason: "user" | "shutdown" };
  "session.step.started": StepRef & { agent: string; model: ModelRef; started: number };
  "session.step.first-token": StepRef;
  "session.step.streamed": StepRef;
  "session.step.ended": StepRef & { finish: Finish; cost: number; tokens: Tokens };
  "session.step.failed": StepRef & { error: SessionError; cost?: number; tokens?: Tokens };
  "session.text.started": Ordinal;
  "session.text.delta": Ordinal & { delta: string };
  "session.text.ended": Ordinal & { text: string };
  "session.reasoning.started": Ordinal;
  "session.reasoning.delta": Ordinal & { delta: string };
  "session.reasoning.ended": Ordinal & { text: string };
  "session.tool.input.started": ToolRef & { name: string };
  "session.tool.input.ended": ToolRef & { text: string };
  "session.tool.called": ToolRef & { input: Metadata; executed: false };
  "session.tool.progress": ToolRef & { metadata: Metadata };
  "session.tool.success": ToolRef & { content: ToolContent[]; executed: false; metadata?: Metadata; name?: string };
  "session.tool.failed": ToolRef & {
    name?: string;
    error: SessionError;
    executed: false;
    content?: ToolContent[];
    metadata?: Metadata;
  };
  "session.retry.scheduled": StepRef & { attempt: number; at: number; error: SessionError };
  "session.compaction.started": SessionRef & { reason: "auto" | "manual"; inputID?: string };
  "session.compaction.ended": SessionRef & { reason: "auto" | "manual"; text: string; context?: CompactionContext };
  "session.compaction.failed": SessionRef & { reason: "auto" | "manual"; error: SessionError };
  "session.shell.started": SessionRef & { shell: ShellInfo };
  "session.shell.ended": SessionRef & { shell: ShellInfo; output: ShellOutput };
  "permission.asked": PermissionRequest;
  "permission.replied": SessionRef & { requestID: string; reply: "once" | "always" | "reject" };
  "form.created": { form: FormInfo };
  "form.replied": SessionRef & { id: string; answer: FormAnswer };
  "form.cancelled": SessionRef & { id: string };
  /** The Terminal panel's screen changed; it reads the parts from `/api/session/:id/terminal`. */
  "session.terminal.updated": SessionRef & { version: number };
}

export type EventType = keyof EventData;

export type SessionEvent = { [K in EventType]: { type: K; data: EventData[K] } }[EventType];

export type WireEvent = SessionEvent & {
  id: string;
  created: number;
  location: Location;
  durable?: { aggregateID: string; seq: number; version: number };
};

export interface ModelInfo {
  id: string;
  modelID: string;
  providerID: string;
  name: string;
  capabilities: { tools: boolean; input: string[]; output: string[] };
  variants: { id: string }[];
  time: { released: number };
  cost: never[];
  status: "active";
  enabled: true;
  limit: { context: number; output: number };
}

// ---- omp side -------------------------------------------------------------

export interface OmpModel {
  id: string;
  provider: string;
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  thinking?: { efforts?: string[]; requiresEffort?: boolean } | null;
}

export interface OmpBlock {
  type: string;
  text?: string;
  thinking?: string;
  narration?: boolean;
  id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
  intent?: string;
  data?: string;
  mimeType?: string;
}

export interface OmpUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoningTokens?: number;
  cost?: { total?: number };
}

export interface OmpMessage {
  role: string;
  content?: string | OmpBlock[];
  timestamp?: number;
  synthetic?: boolean;
  attribution?: string;
  /** A `custom` message's kind, such as the `/skill:` a user ran. */
  customType?: string;
  provider?: string;
  model?: string;
  usage?: OmpUsage;
  stopReason?: string;
  errorMessage?: string;
  toolCallId?: string;
  toolName?: string;
  details?: unknown;
  isError?: boolean;
  display?: boolean;
  // bashExecution: a `!` command the user ran.
  command?: string;
  output?: string;
  exitCode?: number;
  cancelled?: boolean;
  truncated?: boolean;
}

/** One row of a running command's card, as omp's terminal draws it. */
export interface ShellRow {
  depth: number;
  text: string;
  /** The row being run. */
  active?: boolean;
  failed?: boolean;
  /** What omp notes beside it: how long it took, or a loop's count and variable. */
  note?: string;
}

/** A running command's card, from `omp-shell.ts`. */
export interface ShellView {
  rows: ShellRow[];
  /** The latest output lines. */
  output?: string;
  /** Output lines above those. */
  earlier?: number;
  elapsedMs: number;
}

export interface OmpToolResult {
  content?: OmpBlock[];
  details?: unknown;
}

export interface OmpStreamEvent {
  type: string;
  contentIndex?: number;
  delta?: string;
  content?: string;
  partial?: OmpMessage;
  toolCall?: OmpBlock;
}

export interface TodoPhase {
  name: string;
  tasks: { content: string; status: "pending" | "in_progress" | "completed" | "abandoned" }[];
}

export interface OmpState {
  todoPhases?: TodoPhase[];
  model?: OmpModel;
  thinkingLevel?: string;
  sessionId?: string;
  isStreaming?: boolean;
  planModeEnabled?: boolean;
  systemPrompt?: string[];
  dumpTools?: { name: string; description?: string; parameters?: unknown }[];
}

/** One stdout frame. Only the fields the bridge reads. */
export interface OmpFrame {
  type: string;
  id?: string;
  command?: string;
  success?: boolean;
  data?: unknown;
  error?: unknown;
  code?: string;
  /** An AgentMessage on `message_*`/`turn_end`; a string on `notice` and dialog requests. */
  message?: OmpMessage | string;
  assistantMessageEvent?: OmpStreamEvent;
  /** A `btw_record` frame's side question. */
  record?: OmpBtwRecord;
  /** A `subagent_lifecycle` or `subagent_event` frame's agent. */
  payload?: { id: string; sessionFile?: string; event?: OmpFrame };
  toolCallId?: string;
  toolName?: string;
  args?: Record<string, unknown>;
  intent?: string;
  /** A `setStatus` request's line. */
  statusKey?: string;
  statusText?: string;
  partialResult?: OmpToolResult;
  result?: OmpToolResult & { summary?: string };
  isError?: boolean;
  isTerminal?: boolean;
  /** On a non-terminal `agent_end`: only a background job's result can resume it. */
  awaitingAsyncWork?: boolean;
  agentInvoked?: boolean;
  status?: string;
  attempt?: number;
  delayMs?: number;
  errorMessage?: string;
  aborted?: boolean;
  skipped?: boolean;
  text?: string;
  // available_commands_update
  commands?: { name: string; description?: string }[];
  // extension_ui_request
  method?: string;
  title?: string;
  options?: string[];
  optionDetails?: { description?: string }[];
  approval?: boolean;
  parentToolCallId?: string;
  planFilePath?: string;
  targetId?: string;
  html?: string;
  placeholder?: string;
  prefill?: string;
}

export interface OmpBtwTurn {
  question: string;
  answer: string;
  status: "running" | "complete" | "cancelled" | "error" | "interrupted";
  error?: string;
}

/** A side question's topic: its first turn, then the follow-ups. */
export interface OmpBtwRecord extends OmpBtwTurn {
  id: string;
  followUps?: OmpBtwTurn[];
}

export function toTokens(usage: OmpUsage | undefined): Tokens {
  const reasoning = usage?.reasoningTokens ?? 0;
  return {
    input: usage?.input ?? 0,
    output: Math.max(0, (usage?.output ?? 0) - reasoning),
    reasoning,
    cache: { read: usage?.cacheRead ?? 0, write: usage?.cacheWrite ?? 0 },
  };
}

/** A step cut off before the provider counted anything would read as an empty context window. */
export function measured(usage: OmpUsage | undefined): boolean {
  return Boolean(usage && (usage.input || usage.output || usage.cacheRead || usage.cacheWrite));
}

/** omp's mark on a turn it ended itself, as it does before compacting for an approved plan: not an error. */
export const SILENT_ABORT = "__omp.silent_abort__";

export function toFinish(stopReason: string | undefined): Finish {
  switch (stopReason) {
    case "stop":
      return "stop";
    case "toolUse":
      return "tool-calls";
    case "length":
      return "length";
    case "error":
    case "aborted":
      return "error";
    default:
      return "unknown";
  }
}

/** Joined text of an omp message or tool result. */
export function textOf(content: string | OmpBlock[] | undefined): string {
  if (typeof content === "string") return content;
  let out = "";
  for (const block of content ?? []) if (block.type === "text" && block.text) out += (out ? "\n" : "") + block.text;
  return out;
}

/** One of omp's background jobs; a subagent is a job of type `task`. */
export interface Job {
  id: string;
  type: string;
  status: string;
  label: string;
  startTime: number;
  command?: string;
  intent?: string;
}

/** A shell command's newest output, while omp runs it and after it moves to the background. */
export interface Shell {
  callID: string;
  command: string;
  output: string;
  startTime: number;
  /** The turn still waits on it; it is not a background job yet. */
  foreground: boolean;
  /** How omp last reported its job: `running`, `completed`, `failed` or `cancelled`. */
  state?: string;
}

/** A subagent as `omp-agents.ts` reports it. */
export interface RosterEntry {
  name: string;
  /** `running`, `idle`, `parked` or `aborted`. */
  status: string;
  sessionFile?: string;
  provider?: string;
  model?: string;
  thinking?: string;
}

/** `/webchat-agent <json>`. */
export interface AgentCommand {
  request: string;
  name: string;
  action: "send" | "deliver" | "interrupt" | "remove" | "model";
  text?: string;
  images?: object[];
  provider?: string;
  modelId?: string;
  thinking?: string;
}

/** How one of the bridge's own slash commands went. */
export interface CommandReply {
  request?: string;
  error?: string;
}

/** Without `request`: a turn that failed after its prompt was accepted. */
export interface AgentReply extends CommandReply {
  name: string;
}

/** A memory is in omp's working memory; a summary is one it consolidated; a file is the `local` backend's. */
export type MemoryKind = "memory" | "summary" | "fact" | "file";

export interface MemoryEntry {
  id: string;
  kind: MemoryKind;
  /** A list carries only its start. */
  content: string;
  source?: string;
  timestamp?: string;
  /** A summary was made from it, and may still quote it once it is deleted. */
  summarised?: boolean;
}

export interface MemoryBank {
  id: string;
  counts: Partial<Record<MemoryKind, number>>;
}

export interface MemoryPage {
  banks: MemoryBank[];
  /** The bank listed: the one asked for, or the first when there is no such bank. */
  bank: string;
  kind: MemoryKind;
  entries: MemoryEntry[];
  /** Matches in all, of which `entries` is one page. */
  total: number;
}

/** `/webchat-memory <json>`, which `omp-memory.ts` answers on `webchat.memory`. */
export type MemoryCommand = { request: string; kind: MemoryKind; id: string } & ({ op: "delete" } | { op: "update"; content: string });

export interface MemoryReply {
  request: string;
  error?: string;
}
