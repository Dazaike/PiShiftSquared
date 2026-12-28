import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { splitHunks, undoChange, writePatch } from "./changes";

const dir = mkdtempSync(join(tmpdir(), "webchat-changes-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const lines = (count: number): string[] => Array.from({ length: count }, (_, index) => `line ${index + 1}`);
const file = (name: string, text: string): string => {
  writeFileSync(join(dir, name), text);
  return join(dir, name);
};

describe("changes", () => {
  test("a patch of two hunks splits into one patch each, with its own counts", () => {
    const parts = splitHunks({
      file: "a.txt",
      patch: "--- a/a.txt\n+++ b/a.txt\n@@ -1,1 +1,2 @@\n one\n+two\n@@ -9,2 +10,1 @@\n nine\n-ten\n",
      additions: 1,
      deletions: 1,
      status: "modified",
    });
    expect(parts.map((part) => [part.additions, part.deletions])).toEqual([
      [1, 0],
      [0, 1],
    ]);
    expect(parts[1]!.patch).toBe("--- a/a.txt\n+++ b/a.txt\n@@ -9,2 +10,1 @@\n nine\n-ten\n");
  });

  test("undo restores a CRLF file with a BOM byte for byte, even after lines moved", async () => {
    const before = `\uFEFF${lines(12).join("\r\n")}\r\n`;
    const after = before.replace("line 8", "changed");
    const path = file("crlf.txt", `\uFEFFinserted\r\n${after.slice(1)}`);
    await undoChange(dir, writePatch("crlf.txt", before, after)!);
    expect(readFileSync(path, "utf8")).toBe(`\uFEFFinserted\r\n${before.slice(1)}`);
  });

  test("undo keeps a missing final newline missing", async () => {
    const path = file("tail.txt", "a\nb\nnew");
    await undoChange(dir, writePatch("tail.txt", "a\nb\nold", "a\nb\nnew")!);
    expect(readFileSync(path, "utf8")).toBe("a\nb\nold");
  });

  test("a change whose lines were edited since is refused and the file left alone", async () => {
    const before = `${lines(5).join("\n")}\n`;
    const change = writePatch("stale.txt", before, before.replace("line 3", "agent"))!;
    const path = file("stale.txt", before.replace("line 3", "mine"));
    await expect(undoChange(dir, change)).rejects.toThrow("changed since");
    expect(readFileSync(path, "utf8")).toBe(before.replace("line 3", "mine"));
  });

  test("undoing a new file deletes it only while it is as it was written", async () => {
    const change = writePatch("new.txt", null, "hello\nworld\n")!;
    expect(change.status).toBe("added");
    const path = file("new.txt", "hello\nworld\nmore\n");
    await expect(undoChange(dir, change)).rejects.toThrow("changed since");
    expect(existsSync(path)).toBe(true);
    file("new.txt", "hello\nworld\n");
    await undoChange(dir, change);
    expect(existsSync(path)).toBe(false);
  });
});
