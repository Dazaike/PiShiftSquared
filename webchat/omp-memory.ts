/**
 * Loaded into the omp `memory.ts` starts to change a memory (`--extension`). `/webchat-memory
 * <json>` edits or deletes one through the session's own `memory_edit`, so omp's search index and
 * embeddings follow, and answers on `webchat.memory`.
 *
 * The import is omp's own module, so the registry is the one the running session uses.
 */

import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { MemoryCommand, MemoryReply } from "./wire";

/** omp opens the bank in the background once the session starts. */
const OPEN_TIMEOUT_MS = 60_000;

/** The parts of omp's `MnemopiSessionState` used here. */
interface State {
  getScopedMemory: (id: string) => Promise<{ store: "working" | "episodic" | "fact" } | null>;
  editScopedMemory: (op: "update" | "forget" | "invalidate", id: string, options?: { content?: string }) => Promise<{ status: string }>;
  consolidate: (options: { retain: false; sleep: false }) => Promise<void>;
}

interface Context {
  ui?: { setStatus?: (key: string, text: string | undefined) => void };
}

interface Api {
  registerCommand: (name: string, command: { description: string; handler: (args: string, context: Context) => Promise<void> }) => void;
}

/** omp keeps a session's memory under a private symbol of the session. */
async function memoryState(): Promise<State> {
  const deadline = Date.now() + OPEN_TIMEOUT_MS;
  while (Date.now() < deadline) {
    for (const ref of AgentRegistry.global().list()) {
      const session: object | null = ref.session;
      if (!session) continue;
      const key = Object.getOwnPropertySymbols(session).find((symbol) => symbol.description === "mnemopi.sessionState");
      if (key) return Reflect.get(session, key) as State;
    }
    await Bun.sleep(100);
  }
  throw new Error("omp could not open this memory bank");
}

/**
 * omp's `memory_edit`: a memory is rewritten or forgotten; a summary, which omp neither rewrites
 * nor deletes, is retired so recall skips it; a fact is read-only.
 */
async function change(command: MemoryCommand): Promise<void> {
  const state = await memoryState();
  const found = await state.getScopedMemory(command.id);
  if (!found || found.store !== (command.kind === "summary" ? "episodic" : "working")) throw new Error("That memory no longer exists");
  const { status } =
    command.op === "update"
      ? await state.editScopedMemory("update", command.id, { content: command.content })
      : await state.editScopedMemory(command.kind === "summary" ? "invalidate" : "forget", command.id);
  if (status !== "updated" && status !== "deleted" && status !== "invalidated") throw new Error("omp could not change this memory");
  // Waits for the new text's embedding to be written.
  await state.consolidate({ retain: false, sleep: false });
}

export default function memory(omp: Api): void {
  omp.registerCommand("webchat-memory", {
    description: "Edit memory (used by the app)",
    handler: async (args, context) => {
      const command = JSON.parse(args) as MemoryCommand;
      const answer = (reply: MemoryReply): void => context.ui?.setStatus?.("webchat.memory", JSON.stringify(reply));
      try {
        await change(command);
        answer({ request: command.request });
      } catch (error) {
        answer({ request: command.request, error: error instanceof Error ? error.message : String(error) });
      }
    },
  });
}
