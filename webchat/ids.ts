import { createHash, randomBytes } from "node:crypto";

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const MASK_48 = 0xffffffffffffn;

export type IdPrefix = "evt" | "msg" | "per" | "frm" | "sh";

function base62(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += BASE62[byte % 62];
  return out;
}

function hex12(value: bigint): string {
  return (value & MASK_48).toString(16).padStart(12, "0");
}

let lastMs = 0;
let counter = 0;

/** OpenCode ascending ID. One counter for every prefix keeps same-millisecond IDs in mint order. */
export function ascendingId(prefix: IdPrefix): string {
  const ms = Date.now();
  if (ms !== lastMs) {
    lastMs = ms;
    counter = 0;
  }
  counter++;
  return `${prefix}_${hex12(BigInt(ms) * 4096n + BigInt(counter))}${base62(randomBytes(14))}`;
}

/** Message ID for an omp transcript entry: sorts by entry time, stable across reads. */
export function entryMessageId(entryMs: number, entryId: string, offset = 0): string {
  return `msg_${hex12(BigInt(entryMs) * 4096n + BigInt(offset))}${entryId.padEnd(14, "0")}`;
}

/** Creation time in the first 48 bits of a UUIDv7, or 0 for any other UUID. */
export function uuidV7Ms(uuid: string): number {
  const hex = uuid.replace(/-/g, "");
  return hex.length === 32 && hex[12] === "7" ? Number.parseInt(hex.slice(0, 12), 16) : 0;
}

export function uuidV7(): string {
  const bytes = randomBytes(16);
  bytes.writeUIntBE(Date.now(), 0, 6);
  bytes[6] = 0x70 | (bytes[6]! & 0x0f);
  bytes[8] = 0x80 | (bytes[8]! & 0x3f);
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Deterministic descending `ses_` ID for a session omp already has on disk. */
export function sessionIdFor(uuid: string): string {
  const value = ~(BigInt(uuidV7Ms(uuid)) * 4096n);
  return `ses_${hex12(value)}${base62(createHash("sha1").update(uuid).digest().subarray(0, 14))}`;
}

/** A subagent's chat: the same for one root and agent name, before and after its transcript exists. */
export function childSessionId(rootID: string, name: string): string {
  const digest = createHash("sha1").update(`${rootID}\0${name}`).digest();
  return `ses_${digest.subarray(0, 6).toString("hex")}${base62(digest.subarray(6, 20))}`;
}

export function projectIdFor(directory: string): string {
  const normalized = directory.replace(/[\\/]+$/, "").toLowerCase();
  return `prj_${createHash("sha1").update(normalized).digest("hex").slice(0, 26)}`;
}
