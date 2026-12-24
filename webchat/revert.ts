/**
 * A staged undo, as the session file keeps it. omp moves its leaf back to before the undone prompt
 * and writes a marker there, so it also reopens rewound; the marker names the leaf to redo to.
 * Shared by the bridge and the extension it loads into omp, so it imports nothing.
 */

export const REVERT_ENTRY = "webchat.revert";

/** A marker's data; one without them ends the undo. */
export interface RevertMarker {
  /** The undone prompt's entry. */
  entry: string;
  /** Where the leaf was before. */
  leaf: string;
}

/** `/webchat-revert <json>`. */
export interface RevertCommand {
  request: string;
  action: "stage" | "clear" | "commit";
  /** The undone prompt: omp's timestamp of it, or else the end of its message ID. */
  at?: number;
  suffix?: string;
}

/** The parts of a session file entry read here. */
export interface BranchEntry {
  type?: string;
  customType?: string;
  /** Of a `custom_message`: who it came from. */
  attribution?: string;
  data?: unknown;
  message?: { role?: string; synthetic?: boolean; attribution?: string };
}

/** Whether `entry` is something the user sent. */
export function isPrompt({ type, message, customType, attribution }: BranchEntry): boolean {
  // A `/skill:` the user ran is kept as a custom message of theirs.
  if (type === "custom_message") return customType === "skill-prompt" && attribution === "user";
  return type === "message" && message?.role === "user" && !message.synthetic && message.attribution !== "agent";
}

/** The undo in force on a branch (root first): its newest marker, unless a prompt came after it. */
export function stagedRevert(branch: readonly BranchEntry[]): RevertMarker | undefined {
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index]!;
    if (isPrompt(entry)) return undefined;
    if (entry.type !== "custom" || entry.customType !== REVERT_ENTRY) continue;
    const marker = entry.data as Partial<RevertMarker> | undefined;
    return marker?.entry && marker.leaf ? { entry: marker.entry, leaf: marker.leaf } : undefined;
  }
  return undefined;
}
