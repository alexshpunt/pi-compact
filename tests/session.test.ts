import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { SessionManager, buildSessionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  buildCompactionCheckpoint,
  buildSlimSession,
  commitInPlace,
  parseSession,
  readSessionPrefix,
  replacementSessionPath,
  serializeSession,
  SessionChangedError,
  type SessionEntry,
} from "../src/session.ts";

type FlushFault = { target: "file" | "directory"; code: string };
const fault = vi.hoisted(() => ({ rename: false, flush: undefined as FlushFault | undefined }));
vi.mock("node:fs", async (load) => {
  const fs = await load<typeof import("node:fs")>();
  return {
    ...fs,
    renameSync: (...args: Parameters<typeof fs.renameSync>) => {
      if (fault.rename) throw new Error("injected rename failure");
      return fs.renameSync(...args);
    },
    fsyncSync: (fd: number) => {
      const flush = fault.flush;
      const target = fs.fstatSync(fd).isDirectory() ? "directory" : "file";
      if (flush?.target !== target) return fs.fsyncSync(fd);
      throw Object.assign(new Error(`${flush.code}: injected ${target} flush failure`), { code: flush.code });
    },
  };
});
const temporaryDirectories: string[] = [];
const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
const runAs = (platform: NodeJS.Platform) => Object.defineProperty(process, "platform", { ...realPlatform, value: platform });

afterEach(async () => {
  fault.rename = false;
  fault.flush = undefined;
  Object.defineProperty(process, "platform", realPlatform);
  const { rm } = await import("node:fs/promises");
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

/**
 * Branch layout used by the behaviour tests.
 *
 *   0 session        7 user     "second question"
 *   1 model_change   8 assistant (thinking + toolCall-2 + text)   <- boundary of c2
 *   2 thinking_level 9 toolResult-2
 *   3 user           10 compaction c2 (firstKeptEntryId = assistant at 8)
 *   4 assistant      11 user     "third question"
 *   5 toolResult-1   12 assistant (thinking + toolCall-3 + text)
 *   6 compaction c1  13 toolResult-3
 */
function fixtureEntries(): SessionEntry[] {
  return [
    { type: "session", version: 3, id: "fixture-session", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/tmp" },
    { type: "model_change", id: "m1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", provider: "openai-codex", modelId: "gpt-test" },
    { type: "thinking_level_change", id: "t1", parentId: "m1", timestamp: "2026-01-01T00:00:01.500Z", thinkingLevel: "high" },
    { type: "message", id: "u1", parentId: "t1", timestamp: "2026-01-01T00:00:02.000Z", message: { role: "user", content: "first question", timestamp: 1 } },
    {
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: "2026-01-01T00:00:03.000Z",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "old reasoning", thinkingSignature: "sig" },
          { type: "toolCall", id: "call-1", name: "read", arguments: {} },
          { type: "text", text: "old answer" },
        ],
        stopReason: "toolUse",
        responseId: "response-1",
      },
    },
    { type: "message", id: "r1", parentId: "a1", timestamp: "2026-01-01T00:00:04.000Z", message: { role: "toolResult", toolCallId: "call-1", content: [{ type: "text", text: "old output" }] } },
    { type: "compaction", id: "c1", parentId: "r1", timestamp: "2026-01-01T00:00:05.000Z", summary: "older summary", firstKeptEntryId: "u1", tokensBefore: 10 },
    { type: "message", id: "u2", parentId: "c1", timestamp: "2026-01-01T00:00:06.000Z", message: { role: "user", content: "second question", timestamp: 2 } },
    {
      type: "message",
      id: "a2",
      parentId: "u2",
      timestamp: "2026-01-01T00:00:07.000Z",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "recent reasoning", thinkingSignature: "sig" },
          { type: "toolCall", id: "call-2", name: "read", arguments: {} },
          { type: "text", text: "recent answer" },
        ],
        stopReason: "toolUse",
      },
    },
    { type: "message", id: "r2", parentId: "a2", timestamp: "2026-01-01T00:00:08.000Z", message: { role: "toolResult", toolCallId: "call-2", content: [{ type: "text", text: "recent output" }] } },
    { type: "compaction", id: "c2", parentId: "r2", timestamp: "2026-01-01T00:00:09.000Z", summary: "newest summary", firstKeptEntryId: "a2", tokensBefore: 20 },
    { type: "message", id: "u3", parentId: "c2", timestamp: "2026-01-01T00:00:10.000Z", message: { role: "user", content: "third question", timestamp: 3 } },
    {
      type: "message",
      id: "a3",
      parentId: "u3",
      timestamp: "2026-01-01T00:00:11.000Z",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "latest reasoning" },
          { type: "toolCall", id: "call-3", name: "bash", arguments: { command: "true" } },
          { type: "text", text: "latest answer" },
        ],
        stopReason: "toolUse",
      },
    },
    { type: "message", id: "r3", parentId: "a3", timestamp: "2026-01-01T00:00:12.000Z", message: { role: "toolResult", toolCallId: "call-3", content: [{ type: "text", text: "latest output" }] } },
  ];
}

function fixtureText(entries = fixtureEntries()): string {
  return `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

function parse(entries = fixtureEntries()) {
  return parseSession(Buffer.from(fixtureText(entries)), "fixture.jsonl");
}

function contents(entries: SessionEntry[]): string[] {
  return entries.flatMap((entry) => {
    if (entry.type !== "message") return [entry.type];
    const value = entry.message?.role === "user" ? entry.message.content : entry.message?.content.map((block: { type: string }) => block.type).join("+");
    return [`${entry.message?.role}: ${value}`];
  });
}

test.each(["omitted", "present"] as const)("committing with %s tool usage in the live context", async (usage) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-surgery-commit-"));
  temporaryDirectories.push(directory);
  const source = join(directory, "source.jsonl");
  const replacement = join(directory, "replacement.jsonl");
  const original = parse();
  const checkpoint = serializeSession(buildCompactionCheckpoint(original));
  await writeFile(source, original.raw);
  await writeFile(replacement, checkpoint);

  const manager = SessionManager.open(source);
  const leaf = manager.getLeafId();
  const liveContext = buildSessionContext(manager.getEntries(), leaf);
  const result = liveContext.messages.find((message) => message.role === "toolResult");
  expect(result).toBeDefined();
  Object.assign(result!, { usage: usage === "omitted" ? undefined : { totalTokens: 1 } });

  if (usage === "omitted") {
    expect(commitInPlace(source, replacement, original, leaf, liveContext)).toBe(0);
    expect(await readFile(source)).toEqual(checkpoint);
  } else {
    expect(() => commitInPlace(source, replacement, original, leaf, liveContext)).toThrow(
      "the live manager and disk disagree on Pi's current context",
    );
    expect(await readFile(source)).toEqual(original.raw);
  }
});

test("archive survives a failed replacement and retry without losing original lines", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-archive-"));
  temporaryDirectories.push(directory);
  const source = join(directory, "source.jsonl");
  const replacement = join(directory, "replacement.jsonl");
  const original = parse();
  await writeFile(source, original.raw);
  await writeFile(replacement, serializeSession(buildCompactionCheckpoint(original)));
  const leaf = original.entries.at(-1)!.id!;
  fault.rename = true;
  expect(() => commitInPlace(source, replacement, original, leaf)).toThrow("injected rename failure");
  const firstArchive = await readFile(join(directory, "source.archive.jsonl"), "utf8");
  expect(await readFile(source)).toEqual(original.raw);
  fault.rename = false;
  commitInPlace(source, replacement, original, leaf);
  expect(await readFile(join(directory, "source.archive.jsonl"), "utf8")).toBe(firstArchive);

  const live = await readFile(source, "utf8");
  const all = new Set((firstArchive + live).trimEnd().split("\n"));
  for (const line of original.raw.toString().trimEnd().split("\n").slice(1)) expect(all.has(line)).toBe(true);
  const archiveLines = firstArchive.trimEnd().split("\n");
  expect(new Set(archiveLines).size).toBe(archiveLines.length);
});

/** A session file with its prepared replacement, ready to commit. */
async function preparedTrim() {
  const directory = await mkdtemp(join(tmpdir(), "pi-archive-flush-"));
  temporaryDirectories.push(directory);
  const source = join(directory, "source.jsonl");
  const replacement = join(directory, "replacement.jsonl");
  const original = parse();
  const checkpoint = serializeSession(buildCompactionCheckpoint(original));
  await writeFile(source, original.raw);
  await writeFile(replacement, checkpoint);
  const commit = () => commitInPlace(source, replacement, original, original.entries.at(-1)!.id!);
  return { source, archive: join(directory, "source.archive.jsonl"), original, checkpoint, commit };
}

test("trims on Windows, which refuses to flush a directory", async () => {
  const { source, archive, original, checkpoint, commit } = await preparedTrim();
  runAs("win32");
  fault.flush = { target: "directory", code: "EPERM" };

  commit();

  expect(await readFile(source)).toEqual(checkpoint);
  const kept = new Set((await readFile(archive, "utf8") + checkpoint.toString()).split("\n"));
  for (const line of original.raw.toString().trimEnd().split("\n").slice(1)) expect(kept.has(line)).toBe(true);
});

test.each([
  { platform: "win32", target: "file", code: "EPERM" },
  { platform: "win32", target: "directory", code: "EIO" },
  { platform: "linux", target: "directory", code: "EPERM" },
] as const)("leaves the session untouched when the archive $target flush fails with $code on $platform", async ({ platform, ...flush }) => {
  const { source, original, commit } = await preparedTrim();
  runAs(platform);
  fault.flush = flush;

  expect(commit).toThrow(flush.code);

  expect(await readFile(source)).toEqual(original.raw);
});

test("rejects a branch switch while a replacement is being prepared", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-trim-switch-"));
  temporaryDirectories.push(directory);
  const source = join(directory, "source.jsonl");
  const replacement = join(directory, "replacement.jsonl");
  const entries = fixtureEntries();
  entries.push({ type: "custom", id: "old-leaf", parentId: "r3", customType: "state", data: 1 });
  await writeFile(source, fixtureText(entries));
  const snapshot = await readSessionPrefix(source);
  await writeFile(replacement, serializeSession(buildCompactionCheckpoint(snapshot)));
  entries.push({ type: "custom", id: "new-leaf", parentId: "r3", customType: "state", data: 2 });
  const switched = fixtureText(entries);
  await writeFile(source, switched);

  expect(() => commitInPlace(source, replacement, snapshot, "new-leaf")).toThrow(SessionChangedError);
  expect(await readFile(source, "utf8")).toBe(switched);
});

test("archives abandoned branches on both sides of the boundary without changing active context", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-archive-branches-"));
  temporaryDirectories.push(directory);
  const source = join(directory, "source.jsonl");
  const replacement = join(directory, "replacement.jsonl");
  const entries = fixtureEntries();
  const before: SessionEntry = { type: "message", id: "off-before", parentId: "u1", timestamp: "2026-01-01T00:00:02.500Z", message: { role: "user", content: "abandoned before boundary", timestamp: 5 } };
  const after: SessionEntry = { type: "message", id: "off-after", parentId: "c2", timestamp: "2026-01-01T00:00:09.500Z", message: { role: "user", content: "abandoned after boundary", timestamp: 6 } };
  const beforeChild: SessionEntry = { ...before, id: "off-before-child", parentId: "off-before" };
  const afterChild: SessionEntry = { ...after, id: "off-after-child", parentId: "off-after" };
  entries.splice(entries.findIndex((entry) => entry.id === "a1"), 0, before, beforeChild);
  entries.splice(entries.findIndex((entry) => entry.id === "u3"), 0, after, afterChild);
  const lines = fixtureText(entries).trimEnd().split("\n");
  // Non-canonical whitespace makes a parsed-and-reserialized archive fail this check.
  const beforeIndex = entries.findIndex((entry) => entry.id === before.id);
  lines[beforeIndex] = `  ${lines[beforeIndex]}  `;
  const raw = `${lines.join("\n")}\n`;
  await writeFile(source, raw);
  const original = await readSessionPrefix(source);
  const context = SessionManager.open(source).buildSessionContext();
  await writeFile(replacement, serializeSession(buildCompactionCheckpoint(original)));
  commitInPlace(source, replacement, original, "r3");

  const live = await readFile(source, "utf8");
  const archive = await readFile(join(directory, "source.archive.jsonl"), "utf8");
  const liveEntries = parseSession(Buffer.from(live), source).entries;
  for (const id of ["off-before", "off-before-child", "off-after", "off-after-child"]) {
    expect(liveEntries.map((entry) => entry.id)).not.toContain(id);
  }
  expect(SessionManager.open(source).buildSessionContext()).toEqual(context);
  const liveLines = new Set(live.trimEnd().split("\n").slice(1));
  const archiveLines = new Set(archive.slice(0, -1).split("\n"));
  for (const line of lines.slice(1)) {
    if (!liveLines.has(line)) expect(archiveLines.has(line)).toBe(true);
  }
  expect(archiveLines.has(lines[beforeIndex])).toBe(true);
  expect(archiveLines.has(lines[entries.findIndex((entry) => entry.id === after.id)])).toBe(true);
});
test("rejects invalid UTF-8 rather than rewriting the original bytes", () => {
  const raw = Buffer.concat([Buffer.from(fixtureText().slice(0, -1)), Buffer.from([0xff, 0x0a])]);
  expect(() => parseSession(raw, "invalid.jsonl")).toThrow("not valid UTF-8");
});
test("preserves a noncanonical header and archives every ignored physical line", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-archive-lines-"));
  temporaryDirectories.push(directory);
  const source = join(directory, "source.jsonl");
  const replacement = join(directory, "replacement.jsonl");
  const lines = fixtureText().split("\n");
  lines[0] = `  ${lines[0]}  `;
  lines.splice(2, 0, "", "", "\0\0", "  ");
  await writeFile(source, lines.join("\n"));
  const original = await readSessionPrefix(source);
  await writeFile(replacement, serializeSession(buildCompactionCheckpoint(original)));
  commitInPlace(source, replacement, original, original.entries.at(-1)!.id!);
  const live = await readFile(source, "utf8");
  const archive = await readFile(join(directory, "source.archive.jsonl"), "utf8");
  expect(live.split("\n")[0]).toBe(lines[0]);
  expect(archive.split("\n").filter((line) => line === "")).toHaveLength(3); // two lines plus trailing split
  expect(archive.split("\n")).toContain("\0\0");
  expect(archive.split("\n")).toContain("  ");
});
describe("session surgery", () => {
  test("automatic checkpoint drops everything the model cannot see and keeps the rest unchanged", () => {
    const parsed = parse();
    const checkpoint = buildCompactionCheckpoint(parsed);
    const rebuilt = parseSession(serializeSession(checkpoint), "checkpoint.jsonl");

    // Everything before the newest compaction's first kept entry is gone, together with the older compaction.
    expect(contents(rebuilt.entries)).toEqual([
      "model_change",
      "thinking_level_change",
      "assistant: thinking+toolCall+text",
      "toolResult: text",
      "compaction",
      "user: third question",
      "assistant: thinking+toolCall+text",
      "toolResult: text",
    ]);
    expect(rebuilt.entries.filter((entry) => entry.type === "compaction")).toHaveLength(1);
    expect(rebuilt.entries.find((entry) => entry.type === "compaction")?.summary).toBe("newest summary");
    expect(JSON.stringify(rebuilt.entries)).not.toContain("first question");
    expect(JSON.stringify(rebuilt.entries)).not.toContain("older summary");
    expect(rebuilt.entries.every((entry, index) => entry.parentId === (index === 0 ? null : rebuilt.entries[index - 1].id))).toBe(true);
  });

  test("automatic checkpoint leaves the context Pi sends to the model untouched", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-session-surgery-context-"));
    temporaryDirectories.push(directory);
    const originalPath = join(directory, "original.jsonl");
    const checkpointPath = join(directory, "checkpoint.jsonl");
    const parsed = parse();

    await writeFile(originalPath, parsed.raw);
    await writeFile(checkpointPath, serializeSession(buildCompactionCheckpoint(parsed)));

    expect(SessionManager.open(checkpointPath).buildSessionContext()).toEqual(
      SessionManager.open(originalPath).buildSessionContext(),
    );
  });

  test("both rewrite modes keep extension records, except display-only records", () => {
    const entries = fixtureEntries();
    const output = "x".repeat(10_000);
    const snapshot = { id: "t1", source: "shell:t1", origin: { sessionId: "s" }, status: "completed", output };
    const extra: SessionEntry[] = [
      { type: "custom", id: "x1", parentId: "r1", timestamp: "2026-01-01T00:00:04.100Z", customType: "ask:queued", data: { requestId: "req-1" } },
      { type: "custom_message", id: "x2", parentId: "x1", timestamp: "2026-01-01T00:00:04.200Z", customType: "ask:background-answer", content: "answer", display: false, details: { requestId: "req-1" } },
      { type: "custom", id: "x3", parentId: "x2", timestamp: "2026-01-01T00:00:04.300Z", customType: "ide-nested-results", data: { parentToolCallId: "call-1" } },
      { type: "custom_message", id: "x4", parentId: "x3", timestamp: "2026-01-01T00:00:04.400Z", customType: "terminal-completion", content: "Background terminal completed", display: false, details: { sessions: [snapshot] } },
      { type: "custom", id: "x5", parentId: "x4", timestamp: "2026-01-01T00:00:04.500Z", customType: "terminal-completion-display", data: { sessions: [snapshot] } },
      { type: "custom_message", id: "x6", parentId: "x5", timestamp: "2026-01-01T00:00:04.600Z", customType: "terminal-stale", content: "Background terminal is stale", display: false, details: snapshot },
      { type: "custom", id: "x7", parentId: "x6", timestamp: "2026-01-01T00:00:04.700Z", customType: "terminal-stale-display", data: snapshot },
      { type: "custom", id: "x8", parentId: "x7", timestamp: "2026-01-01T00:00:04.800Z", customType: "agent-foreman-decision", data: { activity: output } },
      { type: "custom", id: "x9", parentId: "x8", timestamp: "2026-01-01T00:00:04.900Z", customType: "pi-agent-transcript/tool-start", data: { toolCallId: "call-1", time: 1 } },
      { type: "custom", id: "x10", parentId: "x9", timestamp: "2026-01-01T00:00:04.950Z", customType: "pi-agent-transcript/tool-start", data: { toolCallId: "call-2", time: 2 } },
    ];
    entries.splice(6, 0, ...extra);
    entries.find((entry) => entry.id === "c1")!.parentId = "x10";
    const parsed = parse(entries);

    for (const build of [buildCompactionCheckpoint, buildSlimSession]) {
      const rebuilt = parseSession(serializeSession(build(parsed)), "rebuilt.jsonl");
      const kept = rebuilt.entries.filter((entry) => entry.type === "custom" || entry.type === "custom_message");
      // The automatic checkpoint keeps call-2 in the visible context, so its start time stays.
      const toolStarts = build === buildCompactionCheckpoint ? ["pi-agent-transcript/tool-start"] : [];
      expect(kept.map((entry) => entry.customType)).toEqual([
        "ask:queued",
        "ask:background-answer",
        "terminal-completion",
        "terminal-stale",
        ...toolStarts,
      ]);
      expect(kept[1].details).toEqual({ requestId: "req-1" });
      // Terminal notices keep their content and session identity without the copied output.
      expect(kept[2].content).toBe("Background terminal completed");
      expect(kept[2].details).toEqual({ sessions: [{ ...snapshot, output: "" }] });
      expect(kept[3].details).toEqual({ ...snapshot, output: "" });
      if (toolStarts.length) expect(kept[4].data).toEqual({ toolCallId: "call-2", time: 2 });
      expect(JSON.stringify(rebuilt.entries)).not.toContain(output);
      expect(rebuilt.entries.every((entry, index) => entry.parentId === (index === 0 ? null : rebuilt.entries[index - 1].id))).toBe(true);
    }
    // The source entries are not modified by the rewrite.
    expect(parsed.entries.find((entry) => entry.id === "x4")?.details.sessions[0].output).toBe(output);
  });

  test("kept extension records stay out of the context Pi sends to the model", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-session-surgery-records-"));
    temporaryDirectories.push(directory);
    const entries = fixtureEntries();
    entries.splice(6, 0, { type: "custom_message", id: "x2", parentId: "r1", timestamp: "2026-01-01T00:00:04.200Z", customType: "ask:background-answer", content: "old answer", display: false });
    entries.find((entry) => entry.id === "c1")!.parentId = "x2";
    const parsed = parse(entries);
    const originalPath = join(directory, "original.jsonl");
    const checkpointPath = join(directory, "checkpoint.jsonl");
    await writeFile(originalPath, parsed.raw);
    await writeFile(checkpointPath, serializeSession(buildCompactionCheckpoint(parsed)));

    expect(SessionManager.open(checkpointPath).buildSessionContext()).toEqual(
      SessionManager.open(originalPath).buildSessionContext(),
    );
    expect(SessionManager.open(checkpointPath).getBranch().some((entry) => entry.type === "custom_message")).toBe(true);
  });

  test("manual surgery cuts tool history and keeps the newest compaction", () => {
    const parsed = parse();
    const slim = buildSlimSession(parsed);
    const rebuilt = parseSession(serializeSession(slim), "slim.jsonl");

    expect(contents(rebuilt.entries)).toEqual([
      "model_change",
      "thinking_level_change",
      "user: first question",
      "assistant: thinking+text",
      "user: second question",
      "assistant: thinking+text",
      "compaction",
      "user: third question",
      "assistant: thinking+text",
    ]);
    expect(rebuilt.entries.filter((entry) => entry.type === "compaction")).toHaveLength(1);
    expect(JSON.stringify(rebuilt.entries)).not.toContain("call-1");
    expect(JSON.stringify(rebuilt.entries)).not.toContain("toolResult");
    expect(rebuilt.entries.every((entry, index) => entry.parentId === (index === 0 ? null : rebuilt.entries[index - 1].id))).toBe(true);
  });

  test("keeps the compaction boundary valid after cutting referenced entries", () => {
    const entries = fixtureEntries();
    const compaction = entries.find((entry) => entry.id === "c2")!;
    compaction.firstKeptEntryId = "r2";
    const rebuilt = parseSession(serializeSession(buildCompactionCheckpoint(parse(entries))), "checkpoint.jsonl");
    const kept = rebuilt.entries.find((entry) => entry.type === "compaction");

    expect(kept?.firstKeptEntryId).toBe(rebuilt.entries.find((entry) => entry.message?.role === "toolResult")?.id);
  });

  test("keeps a materialized compaction tail as the retained context", () => {
    const entries = fixtureEntries();
    const compaction = entries.find((entry) => entry.id === "c2")!;
    delete compaction.firstKeptEntryId;
    compaction.retainedTail = [
      { role: "user", content: "tail question", timestamp: 4 },
      { role: "assistant", content: [{ type: "toolCall", id: "tail-call", name: "read", arguments: {} }], stopReason: "toolUse" },
      { role: "toolResult", toolCallId: "tail-call", content: [{ type: "text", text: "tail output" }] },
    ];

    const checkpoint = buildCompactionCheckpoint(parse(entries));
    expect(checkpoint.entries.find((entry) => entry.type === "compaction")?.retainedTail).toEqual(compaction.retainedTail);

    const slim = buildSlimSession(parse(entries));
    expect(slim.entries.find((entry) => entry.type === "compaction")?.retainedTail).toEqual([
      { role: "user", content: "tail question", timestamp: 4 },
    ]);
  });

  test("refuses to build a checkpoint without a usable compaction", () => {
    const entries: SessionEntry[] = [
      { type: "session", version: 3, id: "fixture-session", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/tmp" },
      { type: "message", id: "u1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "hi", timestamp: 1 } },
    ];
    expect(() => buildCompactionCheckpoint(parse(entries))).toThrow(/no compaction/i);

    const broken = fixtureEntries();
    broken.find((entry) => entry.id === "c2")!.firstKeptEntryId = "missing";
    expect(() => buildCompactionCheckpoint(parse(broken))).toThrow(/first kept entry/i);
  });

  test("replaces the previous rewrite suffix instead of stacking it", () => {
    const original = join("/sessions", "2026-09-09T07-06-23-904Z_01a084fd-3d20-71ae-a6a2-b29ea76c3679.jsonl");
    let path = replacementSessionPath(original);
    for (let round = 0; round < 50; round += 1) path = replacementSessionPath(path);

    const name = basename(path);
    expect(name.split("surgery-")).toHaveLength(2);
    expect(name.startsWith("2026-09-09T07-06-23-904Z_01a084fd-3d20-71ae-a6a2-b29ea76c3679.surgery-")).toBe(true);
    expect(Buffer.byteLength(name)).toBeLessThan(255);

    // A legacy restored name is rebuilt from its base too.
    const legacy = join("/sessions", "2026-09-09T07-06-23-904Z_01a084fd-3d20-71ae-a6a2-b29ea76c3679.restored-2026-09-09T08-38-37-218Z-4625df.jsonl");
    expect(basename(replacementSessionPath(legacy))).toContain("2026-09-09T07-06-23-904Z_01a084fd-3d20-71ae-a6a2-b29ea76c3679.surgery-");
  });

  test("keeps overlong session names within the file name limit", () => {
    const original = join("/sessions", `${"a".repeat(300)}.jsonl`);
    const name = basename(replacementSessionPath(original));

    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(180);
    expect(name.endsWith(".jsonl")).toBe(true);
  });
});
