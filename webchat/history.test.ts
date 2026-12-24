import { expect, test } from "bun:test";
import { parseHistory, parseTodos } from "./history";
import { unifiedDiff } from "./tools";

function entry(id: string, parentId: string | null, second: number, body: Record<string, unknown>): string {
  return JSON.stringify({ type: "message", id, parentId, timestamp: `2026-01-01T00:00:0${second}.000Z`, ...body });
}

test("history follows the active branch, drops pre-reset turns and closes unfinished tools", () => {
  const user = (content: string) => ({ message: { role: "user", content } });
  const lines = [
    JSON.stringify({ type: "session", id: "s", cwd: "C:\\repo" }),
    entry("a1", null, 1, user("before reset")),
    entry("a2", "a1", 2, { type: "reset_boundary" }),
    entry("a3", "a2", 3, user("hello")),
    entry("a4", "a3", 4, {
      message: { role: "assistant", content: [{ type: "text", text: "abandoned" }], stopReason: "stop" },
    }),
    entry("a5", "a3", 5, {
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "C:\\repo\\a.ts:10-12" } }],
        stopReason: "toolUse",
      },
    }),
  ];
  const { messages } = parseHistory(lines.join("\n"), "C:\\repo");
  expect(messages).toMatchObject([
    { type: "user", text: "hello" },
    {
      type: "assistant",
      content: [
        {
          type: "tool",
          name: "read",
          state: {
            status: "error",
            input: { path: "C:\\repo\\a.ts", offset: 10, limit: 3 },
            error: { type: "aborted", message: "Tool execution interrupted" },
          },
        },
      ],
    },
  ]);
  expect(messages).toHaveLength(2);
});

test("omp numbered diffs become unified hunks with shifted line numbers", () => {
  expect(unifiedDiff("f", " 3|a\n-4|x\n+4|y").patch).toContain("@@ -3,2 +3,2 @@\n a\n-x\n+y\n");
  const two = unifiedDiff("f", "+9|new\n 9|kept\n\n 23|a\n-24|b");
  expect(two.patch).toContain("@@ -9,1 +9,2 @@");
  expect(two.patch).toContain("@@ -23,2 +24,1 @@");
  expect(two).toMatchObject({ additions: 1, deletions: 1 });
  expect(unifiedDiff("f", "+1|only").patch).toContain("@@ -0,0 +1,1 @@");
});

test("a proposed plan reads back as its file, and a compaction says what it kept", () => {
  const lines = [
    entry("a1", null, 1, {
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "propose fix-it" } }],
        stopReason: "toolUse",
      },
    }),
    entry("a2", "a1", 2, { type: "compaction", summary: "kept", tokensBefore: 1000, tokensAfter: 100 }),
  ];
  const { messages } = parseHistory(lines.join("\n"), "C:\\repo");
  expect(messages).toMatchObject([
    {
      type: "assistant",
      content: [{ name: "shell" }, { type: "tool", name: "plan", state: { input: { name: "fix-it-plan.md" } } }],
    },
    { type: "compaction", context: { before: 1000, after: 100 } },
  ]);
});

test("a reopened chat's to-do list is the last one that changed, on the active branch", () => {
  const list = (status: string) => [{ name: "Build", tasks: [{ content: "Write it", status }] }];
  const result = (op: string, status: string, isError = false) => ({
    type: "message",
    message: { role: "toolResult", toolName: "todo", toolCallId: op, content: [], details: { op, phases: list(status) }, isError },
  });
  const lines = [
    entry("a", null, 1, result("init", "pending")),
    entry("x", "a", 2, result("done", "abandoned")),
    entry("b", "a", 3, result("done", "completed")),
    entry("c", "b", 4, result("view", "pending")),
    entry("d", "c", 5, result("done", "pending", true)),
  ];
  expect(parseTodos(lines.join("\n"))).toEqual(list("completed") as never);
  lines.push(entry("e", "d", 6, { type: "custom", customType: "user_todo_edit", data: { phases: [] } }));
  expect(parseTodos(lines.join("\n"))).toEqual([]);
});

test("an undone chat reads back whole, until something is sent after the undo", () => {
  const user = (content: string) => ({ message: { role: "user", content } });
  const said = (text: string) => ({ message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } });
  const marker = (data: object) => ({ type: "custom", customType: "webchat.revert", data });
  const lines = [
    entry("a", null, 1, user("first")),
    entry("b", "a", 2, said("one")),
    entry("c", "b", 3, user("second")),
    entry("d", "c", 4, said("two")),
    entry("e", "d", 5, marker({})),
    // Rewound to before "second"; a usage record written late points back at the marker.
    entry("f", "b", 6, marker({ entry: "c", leaf: "e" })),
    entry("g", "a", 7, { type: "model_usage", activeLeafId: "f" }),
  ];
  const texts = (text: string) =>
    parseHistory(text, "C:\\repo").messages.flatMap((message) => (message.type === "user" ? [message.text] : []));
  const undone = parseHistory(lines.join("\n"), "C:\\repo");
  expect(texts(lines.join("\n"))).toEqual(["first", "second"]);
  expect(undone.revert).toBe(undone.messages.find((message) => message.type === "user" && message.text === "second")!.id);

  const committed = [...lines, entry("h", "f", 8, marker({}))].join("\n");
  expect([texts(committed), parseHistory(committed, "C:\\repo").revert]).toEqual([["first"], undefined]);
  const sent = [...lines, entry("h", "f", 8, user("third"))].join("\n");
  expect([texts(sent), parseHistory(sent, "C:\\repo").revert]).toEqual([["first", "third"], undefined]);
});

test("a skill the user ran reads back as what was typed, and counts as a prompt", () => {
  const skill = { type: "custom_message", customType: "skill-prompt", attribution: "user", display: true };
  const lines = [
    entry("a", null, 1, { message: { role: "user", content: "first" } }),
    entry("b", "a", 2, { type: "custom", customType: "webchat.revert", data: { entry: "a", leaf: "a" } }),
    // Sent after the undo, so the undo is over.
    entry("c", "b", 3, { ...skill, content: "The whole skill", details: { name: "push", prompt: "/skill:push now" } }),
  ];
  const { messages, revert } = parseHistory(lines.join("\n"), "C:\\repo");
  expect(messages.map((message) => message.type === "user" && message.text)).toEqual(["first", "/skill:push now"]);
  expect(revert).toBeUndefined();
});

test("files a command changed follow it as their own cards", () => {
  const lines = [
    JSON.stringify({ type: "session", id: "s", cwd: "C:\\repo" }),
    entry("a1", null, 1, {
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "sed -i s/x/y/ a.txt; echo hi > b.txt" } }],
        stopReason: "toolUse",
      },
    }),
    entry("a2", "a1", 2, {
      message: {
        role: "toolResult",
        toolCallId: "c1",
        toolName: "bash",
        content: [{ type: "text", text: "" }],
        details: {
          changes: [
            { tool: "edit", inner: { path: "C:\\repo\\a.txt", diff: "-1|x\n+1|y" } },
            { tool: "write", inner: { resolvedPath: "C:\\repo\\gone-b.txt" } },
          ],
        },
      },
    }),
  ];
  const { messages } = parseHistory(lines.join("\n"), "C:\\repo");
  expect(messages).toMatchObject([
    {
      type: "assistant",
      content: [
        { name: "shell" },
        { name: "edit", state: { input: { path: "C:\\repo\\a.txt" }, metadata: { files: [{ additions: 1, deletions: 1 }] } } },
        { name: "write", state: { input: { path: "C:\\repo\\gone-b.txt", content: "" } } },
      ],
    },
  ]);
});
