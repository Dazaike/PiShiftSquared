/** The commands omp runs: follows its tool frames so a running command's output can be read at any time. */

import type { OmpFrame, Shell } from "./wire";

const OUTPUT_CHARS = 4000;
const KEPT = 20;

interface Result {
  content?: { type: string; text?: string }[];
  details?: { job?: string; async?: { jobId?: string; state?: string } };
}

export function trackShell(shells: Map<string, Shell>, calls: Map<string, { command: string; startTime: number }>, frame: OmpFrame): void {
  const callID = frame.toolCallId;
  if (!callID) return;
  if (frame.type === "tool_execution_start") {
    const command = frame.args?.command ?? frame.args?.code;
    if ((frame.toolName === "bash" || frame.toolName === "eval") && typeof command === "string") calls.set(callID, { command, startTime: Date.now() });
    return;
  }
  const call = calls.get(callID);
  if (!call) return;
  const result = (frame.type === "tool_execution_update" ? frame.partialResult : frame.result) as Result | undefined;
  const known = [...shells].find(([, shell]) => shell.callID === callID)?.[0];
  const id = result?.details?.job ?? result?.details?.async?.jobId ?? known ?? callID;
  const ended = frame.type === "tool_execution_end";
  // Ended without moving to the background: its output is in the chat, and there is no job.
  if (ended && result?.details?.async?.state !== "running") {
    shells.delete(known ?? id);
    return;
  }
  const text = (result?.content?.map((block) => block.text ?? "").join("") ?? "").replace(/(\n*\[(took|backgrounded)[^\n]*\])+\s*$/, "");
  const previous = shells.get(known ?? id);
  if (known && known !== id) shells.delete(known);
  shells.set(id, {
    callID,
    command: call.command,
    startTime: call.startTime,
    output: text ? text.slice(-OUTPUT_CHARS) : (previous?.output ?? ""),
    foreground: !ended && !result?.details?.async && (previous?.foreground ?? true),
    state: result?.details?.async?.state ?? previous?.state,
  });
  for (const old of shells.keys()) {
    if (shells.size <= KEPT) break;
    shells.delete(old);
  }
}
