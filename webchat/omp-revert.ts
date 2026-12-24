/**
 * Loaded into each omp the bridge starts (`--extension`). Rewinds the chat for undo and redo
 * (`/webchat-revert`, answered by `webchat.revert`): omp's RPC can move its leaf, but only an entry
 * written after the move keeps it there when the file is read again.
 */

import { isPrompt, REVERT_ENTRY, stagedRevert, type BranchEntry, type RevertCommand, type RevertMarker } from "./revert";

type Entry = BranchEntry & { id: string; timestamp?: string; message?: BranchEntry["message"] & { timestamp?: number } };

interface Context {
  ui?: { setStatus?: (key: string, text: string | undefined) => void };
  sessionManager: { getEntries: () => Entry[]; getBranch: () => Entry[]; getLeafId: () => string | null };
  waitForIdle: () => Promise<void>;
  navigateTree: (entryID: string) => Promise<{ cancelled: boolean }>;
}

interface Api {
  registerCommand: (name: string, command: { description: string; handler: (args: string, context: Context) => Promise<void> }) => void;
  appendEntry: (customType: string, data: Partial<RevertMarker>) => void;
}

/** Move the leaf, and with it what the model sees. Files the undone turns changed stay as they are. */
async function rewind(omp: Api, context: Context, command: RevertCommand): Promise<void> {
  await context.waitForIdle();
  const { sessionManager } = context;
  const staged = stagedRevert(sessionManager.getBranch());
  if (command.action === "commit") {
    if (staged) omp.appendEntry(REVERT_ENTRY, {});
    return;
  }
  let to: string;
  let marker: Partial<RevertMarker> = {};
  if (command.action === "clear") {
    if (!staged) return;
    to = staged.leaf;
  } else {
    const target = sessionManager
      .getEntries()
       // A custom message's entry carries the time of its message.
      .find((entry) => isPrompt(entry) && ((entry.message?.timestamp ?? Date.parse(entry.timestamp ?? "")) === command.at || entry.id.padEnd(14, "0") === command.suffix));
    if (!target) throw new Error("omp has no record of that message");
    let leaf = staged?.leaf;
    if (!leaf) {
      // An entry of our own to come back to: omp rewinds past a prompt it is sent back to.
      omp.appendEntry(REVERT_ENTRY, {});
      leaf = sessionManager.getLeafId()!;
    }
    to = target.id;
    marker = { entry: to, leaf };
  }
  if ((await context.navigateTree(to)).cancelled) throw new Error("omp refused to rewind");
  omp.appendEntry(REVERT_ENTRY, marker);
}

export default function webchatRevert(omp: Api): void {
  omp.registerCommand("webchat-revert", {
    description: "Undo or redo (used by the web app)",
    handler: async (args, context) => {
      const command = JSON.parse(args) as RevertCommand;
      let error: string | undefined;
      try {
        await rewind(omp, context, command);
      } catch (cause) {
        error = cause instanceof Error ? cause.message : String(cause);
      }
      context.ui?.setStatus?.("webchat.revert", JSON.stringify({ request: command.request, error }));
    },
  });
}
