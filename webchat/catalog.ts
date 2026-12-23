/** One sessionless helper omp per directory answers model, command and lease questions. */

import { isTerminalOnlyCommand } from "../src/shared/terminal-only-commands";
import { DIALOG_METHODS, OmpProcess } from "./omp-process";
import type { ModelInfo, OmpFrame, OmpModel, OmpState } from "./wire";
import type { Processes } from "./processes";

export interface CommandInfo {
  name: string;
  description?: string;
}

interface Helper {
  omp: OmpProcess;
  models?: Promise<OmpModel[]>;
  commands?: Promise<CommandInfo[]>;
}

export function toModelInfo(model: OmpModel): ModelInfo {
  const efforts = model.thinking?.efforts?.map((effort) => effort.toLowerCase()) ?? [];
  const variants = efforts.length && !model.thinking?.requiresEffort ? ["off", ...efforts] : efforts;
  return {
    id: model.id,
    modelID: model.id,
    providerID: model.provider,
    name: model.name ?? model.id,
    capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
    variants: variants.map((id) => ({ id })),
    time: { released: 0 },
    cost: [],
    status: "active",
    enabled: true,
    limit: { context: model.contextWindow ?? 0, output: model.maxTokens ?? 0 },
  };
}

function toCommands(commands: CommandInfo[]): CommandInfo[] {
  return commands
    .filter((command) => !isTerminalOnlyCommand(`/${command.name}`))
    .map(({ name, description }) => ({ name, description }));
}

export class Catalog {
  private readonly helpers = new Map<string, Promise<Helper>>();

  constructor(
    private readonly command: string[],
    private readonly processes: Processes,
  ) {}

  private helper(directory: string): Promise<Helper> {
    const key = directory.toLowerCase();
    let helper = this.helpers.get(key);
    if (helper) return helper;
    let current: Helper | undefined;
    helper = OmpProcess.start({
      command: this.command,
      args: ["--mode", "rpc-ui", "--no-session"],
      cwd: directory,
      started: (pid) => this.processes.assign("", pid),
      onFrame: (frame: OmpFrame, omp: OmpProcess) => {
        if (frame.type === "extension_ui_request" && DIALOG_METHODS[frame.method!]) {
          omp.send({ type: "extension_ui_response", id: frame.id, cancelled: true });
        } else if (frame.type === "available_commands_update" && current) {
          current.commands = Promise.resolve(toCommands(frame.commands ?? []));
        }
      },
    }).then((started) => {
      current = { omp: started };
      void started.exit.then(() => this.helpers.delete(key));
      return current;
    });
    this.helpers.set(key, helper);
    helper.catch(() => this.helpers.delete(key));
    return helper;
  }

  async models(directory: string): Promise<OmpModel[]> {
    const helper = await this.helper(directory);
    helper.models ??= helper.omp
      .request<{ models: OmpModel[] }>({ type: "get_available_models" })
      // The full records run to megabytes; keep what the picker needs.
      .then(({ models }) =>
        models.map(({ id, provider, name, contextWindow, maxTokens, thinking }) => ({
          id,
          provider,
          name,
          contextWindow,
          maxTokens,
          thinking,
        })),
      );
    return helper.models;
  }

  /** A fresh omp's state: the model and thinking level a new session starts with. */
  async defaults(directory: string): Promise<OmpState> {
    const helper = await this.helper(directory);
    return helper.omp.request<OmpState>({ type: "get_state" });
  }

  async commands(directory: string): Promise<CommandInfo[]> {
    const helper = await this.helper(directory);
    helper.commands ??= helper.omp
      .request<{ commands: CommandInfo[] }>({ type: "get_available_commands" })
      .then(({ commands }) => toCommands(commands));
    return helper.commands;
  }

  /** Whether some other omp currently owns this session. */
  async isHeld(directory: string, ompId: string): Promise<boolean> {
    const helper = await this.helper(directory);
    const lease = await helper.omp.request<{ held: string[] }>({ type: "get_session_lease", sessionIds: [ompId] });
    return lease.held.includes(ompId);
  }

  async close(): Promise<void> {
    const helpers = [...this.helpers.values()];
    this.helpers.clear();
    await Promise.all(
      helpers.map((helper) =>
        helper.then(
          ({ omp }) => omp.stop(false),
          () => {},
        ),
      ),
    );
  }
}
