/**
 * Loaded into each omp the bridge starts (`--extension`). omp's RPC can only steer a running
 * subagent, so this drives them from inside: it reports the session's subagents as a status line
 * (`webchat.roster`), and `/webchat-agent <json>` prompts one (reviving it if parked), interrupts
 * it or changes its model, answering on `webchat.agent`.
 *
 * The imports are omp's own modules, so the registry is the one the running session uses.
 */

import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { ensurePersistedRoster } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import type { AgentCommand, AgentReply, RosterEntry } from "./wire";

const INTERVAL_MS = 1000;
/** How long a prompt may take to be refused before it counts as accepted. */
const ADMIT_MS = 2000;
const INTERRUPTED = "Interrupted by user";

interface Model {
  provider: string;
  id: string;
}

/** The parts of omp's `AgentSession` used here; a worker-hosted mirror may lack some. */
interface Session {
  model?: Model;
  configuredThinkingLevel?: () => string | undefined;
  prompt: (text: string, options: object) => Promise<unknown>;
  abort: (options: object) => Promise<void>;
  removeQueuedMessage?: (text: string, queue: "steering") => boolean;
  setModelTemporary?: (model: Model, thinking?: string) => Promise<void>;
}

interface Ref {
  id: string;
  kind: string;
  status: string;
  session: Session | null;
  sessionFile: string | null;
}

interface Context {
  hasUI?: boolean;
  ui?: { setStatus?: (key: string, text: string | undefined) => void };
  sessionManager?: { getSessionFile: () => string | undefined };
  models?: { resolve: (spec: string) => Model | undefined };
}

interface Api {
  on: (event: string, handler: (event: unknown, context: Context) => void) => void;
  registerCommand: (name: string, command: { description: string; handler: (args: string, context: Context) => Promise<void> }) => void;
}

interface Registry {
  list: () => Ref[];
  get: (id: string) => Ref | undefined;
}

function roster(): RosterEntry[] {
  return (AgentRegistry.global() as Registry)
    .list()
    .filter((ref) => ref.kind === "sub")
    .map((ref) => ({
      name: ref.id,
      status: ref.status,
      sessionFile: ref.sessionFile ?? undefined,
      provider: ref.session?.model?.provider,
      model: ref.session?.model?.id,
      thinking: ref.session?.configuredThinkingLevel?.(),
    }));
}

async function live(name: string, context: Context): Promise<Session> {
  const registry = AgentRegistry.global() as Registry;
  if (!registry.get(name)) {
    // Agents from an earlier process are only known once their transcripts are scanned.
    await ensurePersistedRoster(registry, context.sessionManager?.getSessionFile());
  }
  return (await AgentLifecycleManager.global().ensureLive(name)) as unknown as Session;
}

async function act(command: AgentCommand, context: Context, later: (error: string) => void): Promise<void> {
  const session = await live(command.name, context);
  switch (command.action) {
    case "send": {
      // Settles when the turn ends, which must not hold up the reply.
      let admitted = false;
      const turn = session.prompt(command.text ?? "", { streamingBehavior: "steer", images: command.images });
      turn.catch((error: unknown) => {
        if (admitted) later(error instanceof Error ? error.message : String(error));
      });
      const { promise: waited, resolve } = Promise.withResolvers<void>();
      const timer = setTimeout(resolve, ADMIT_MS);
      await Promise.race([turn, waited]).finally(() => clearTimeout(timer));
      admitted = true;
      return;
    }
    case "deliver":
      await session.abort({ reason: INTERRUPTED, deliverQueuedMessages: true });
      return;
    case "interrupt":
      await session.abort({ reason: INTERRUPTED });
      return;
    case "remove":
      if (!session.removeQueuedMessage?.(command.text ?? "", "steering")) throw new Error("Already read by the agent");
      return;
    case "model": {
      const model = context.models?.resolve(`${command.provider}/${command.modelId}`);
      if (!model) throw new Error(`Model not found: ${command.provider}/${command.modelId}`);
      if (!session.setModelTemporary) throw new Error("This subagent's model can't be changed");
      await session.setModelTemporary(model, command.thinking);
      return;
    }
  }
}

export default function webchatAgents(omp: Api): void {
  let latest: Context | undefined;
  let sent = "[]";
  let timer: NodeJS.Timeout | undefined;

  const publish = (context: Context | undefined): void => {
    // Subagents load this extension too; only the main session, which has the UI, reports.
    if (!context?.hasUI || !context.ui?.setStatus) return;
    const text = JSON.stringify(roster());
    if (text === sent) return;
    sent = text;
    context.ui.setStatus("webchat.roster", text);
  };

  const watch = (_event: unknown, context: Context): void => {
    if (!context.hasUI) return;
    latest = context;
    publish(context);
    if (timer) return;
    // An agent can change while the main session is idle, with no event to say so.
    timer = setInterval(() => publish(latest), INTERVAL_MS);
    timer.unref?.();
  };

  for (const event of ["session_start", "session_switch", "agent_start", "tool_execution_start", "tool_execution_end", "agent_end"]) {
    omp.on(event, watch);
  }

  omp.registerCommand("webchat-agent", {
    description: "Talk to a subagent (used by the web app)",
    handler: async (args, context) => {
      const command = JSON.parse(args) as AgentCommand;
      const reply = (answer: AgentReply): void => context.ui?.setStatus?.("webchat.agent", JSON.stringify(answer));
      try {
        await act(command, context, (error) => reply({ name: command.name, error }));
        // The new state goes out first, so it is in place when the request resolves.
        publish(context);
        reply({ request: command.request, name: command.name });
      } catch (error) {
        reply({ request: command.request, name: command.name, error: error instanceof Error ? error.message : String(error) });
      }
    },
  });
}
