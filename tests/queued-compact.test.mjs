import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { PiIntegrationTest, assistantMessage, text, toolCall, getToolExecution } from "pi-coding-agent-test";

const extension = fileURLToPath(new URL("../index.ts", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/queued-compact.ts", import.meta.url));
const surgeryFixture = fileURLToPath(new URL("./fixtures/automatic-probe.ts", import.meta.url));
const artifactsDir = fileURLToPath(new URL("../.tmp/test-runs", import.meta.url));
const content = message => typeof message.content === "string" ? message.content : (message.content ?? []).filter(block => block.type === "text").map(block => block.text).join("");

test("queued follow-up survives fresh compaction before the next request", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-compact-queue-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, ".pi"));
  await mkdir(join(cwd, "agent", "extensions"), { recursive: true });
  await writeFile(join(cwd, "agent", "extensions", "session-surgery.json"), JSON.stringify({ autoAfterCompaction: false }));
  await writeFile(join(cwd, ".pi", "settings.json"), JSON.stringify({ compaction: { enabled: false } }));
  const result = await new PiIntegrationTest({
    testName: "queued-compact-boundary", cwd, artifactsDir, extensions: [extension, fixture], tools: ["compact"],
    rawMode: false, piCommand: process.env.PI_COMPACT_TEST_PI ?? "pi", isolateUserResources: false,
    environment: { PI_CODING_AGENT_DIR: join(cwd, "agent") }, timeoutMs: 30000,
    conversation: [
      assistantMessage([toolCall({ id: "compact-1", name: "compact", arguments: { summary: "checkpoint 2701", fresh: true } })], { stopReason: "toolUse" }),
      assistantMessage([text("Follow-up handled.")]),
    ],
  }).run("Perform the milestone.");
  const messages = result.providerRequests[1].messages;
  assert.ok(messages.some(message => content(message).includes("checkpoint 2701")), "summary reaches the very next request");
  assert.ok(messages.some(message => content(message).includes("queued notice 2701")), "queued notice reaches the very next request");
  const events = (await readFile(join(cwd, "queue-events.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(events.map(event => event.type), ["queued", "compacted", "next-turn"]);
  assert.equal(events[1].reason, "threshold");
  assert.equal(events[2].enabled, false);
});

test("the latest pending handoff wins and automatic compaction is restored", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-compact-replace-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, ".pi"));
  await mkdir(join(cwd, "agent", "extensions"), { recursive: true });
  await writeFile(join(cwd, "agent", "extensions", "session-surgery.json"), JSON.stringify({ autoAfterCompaction: false }));
  await writeFile(join(cwd, ".pi", "settings.json"), JSON.stringify({ compaction: { enabled: true, reserveTokens: 0 } }));
  const result = await new PiIntegrationTest({
    testName: "queued-compact-replacement", cwd, artifactsDir, extensions: [extension, fixture], tools: ["compact"],
    rawMode: false, piCommand: process.env.PI_COMPACT_TEST_PI ?? "pi", isolateUserResources: false,
    environment: { PI_CODING_AGENT_DIR: join(cwd, "agent") }, timeoutMs: 30000,
    conversation: [
      assistantMessage([
        toolCall({ id: "compact-first", name: "compact", arguments: { summary: "older checkpoint 2701", fresh: true } }),
        toolCall({ id: "compact-second", name: "compact", arguments: { summary: "newer checkpoint 2701", fresh: true } }),
      ], { stopReason: "toolUse" }),
      assistantMessage([text("Follow-up handled.")]),
    ],
  }).run("Perform the milestone.");
  assert.equal(getToolExecution(result, "compact-first").isError, false);
  assert.equal(getToolExecution(result, "compact-second").isError, false);
  const second = getToolExecution(result, "compact-second");
  assert.equal(second.result.details.replaced, true);
  const branch = result.traceEvents.filter(event => event.type === "session_snapshot").at(-1).branch;
  assert.deepEqual(branch.filter(entry => entry.type === "compaction").map(entry => entry.summary), ["newer checkpoint 2701"]);
  const messages = result.providerRequests[1].messages;
  assert.ok(messages.some(message => content(message).includes("newer checkpoint 2701")));
  assert.ok(!messages.some(message => content(message).includes("older checkpoint 2701")));
  // Follow-ups are dequeued one per response; the second is in a later request.
  assert.equal(result.providerRequests.at(-1).messages.filter(message => content(message).includes("queued notice 2701")).length, 2);
  const events = (await readFile(join(cwd, "queue-events.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(events.slice(0, 4).map(event => event.type), ["queued", "queued", "compacted", "next-turn"]);
  assert.ok(events.filter(event => event.type === "next-turn").every(event => event.enabled === true));
});

test("another extension can cancel a queued-boundary checkpoint", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-compact-cancel-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, ".pi"));
  await mkdir(join(cwd, "agent", "extensions"), { recursive: true });
  await writeFile(join(cwd, "agent", "extensions", "session-surgery.json"), JSON.stringify({ autoAfterCompaction: false }));
  await writeFile(join(cwd, ".pi", "settings.json"), JSON.stringify({ compaction: { enabled: false } }));
  const result = await new PiIntegrationTest({
    testName: "queued-compact-cancel", cwd, artifactsDir, extensions: [extension, fixture], tools: ["compact"],
    rawMode: false, piCommand: process.env.PI_COMPACT_TEST_PI ?? "pi", isolateUserResources: false,
    environment: { PI_CODING_AGENT_DIR: join(cwd, "agent"), PI_COMPACT_QUEUE_CANCEL: "1" }, timeoutMs: 30000,
    conversation: [
      assistantMessage([toolCall({ id: "compact-1", name: "compact", arguments: { summary: "cancelled checkpoint 2701", fresh: true } })], { stopReason: "toolUse" }),
      assistantMessage([text("Follow-up handled.")]),
    ],
  }).run("Perform the milestone.");
  const branch = result.traceEvents.filter(event => event.type === "session_snapshot").at(-1).branch;
  assert.equal(branch.filter(entry => entry.type === "compaction").length, 0);
  assert.ok(result.providerRequests[1].messages.some(message => content(message).includes("queued notice 2701")));
  const notice = branch.find(entry => entry.type === "custom_message" && entry.customType === "compact-error");
  assert.ok(notice, "the cancellation produces a notice");
  assert.ok(result.providerRequests[1].messages.some(message => content(message) === content(notice)), "the next request receives the notice");
  const events = (await readFile(join(cwd, "queue-events.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(events.map(event => event.type), ["queued", "cancelled"]);
});

test("queued-boundary compaction awaits session trimming before continuing", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-surgery-integration-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, ".pi"));
  await writeFile(join(cwd, ".pi", "settings.json"), JSON.stringify({ compaction: { enabled: false } }));
  await writeFile(join(cwd, "history.txt"), "historical evidence before the handoff\n".repeat(500));
  const result = await new PiIntegrationTest({
    testName: "queued-compact-trim", cwd, artifactsDir, extensions: [surgeryFixture, fixture], tools: ["read", "compact"],
    rawMode: false, piCommand: process.env.PI_COMPACT_TEST_PI ?? "pi", isolateUserResources: false,
    environment: { PI_CODING_AGENT_DIR: join(cwd, "agent"), PI_SURGERY_TEST_COMPACTIONS: "0" }, timeoutMs: 30000,
    conversation: [
      assistantMessage([toolCall({ id: "history", name: "read", arguments: { path: "history.txt" } })], { stopReason: "toolUse" }),
      assistantMessage([toolCall({ id: "compact-1", name: "compact", arguments: { summary: "trimmed checkpoint 2701", fresh: true } })], { stopReason: "toolUse" }),
      assistantMessage([text("Follow-up handled.")]),
    ],
  }).run("Review history, compact and continue.");
  const observations = (await readFile(join(cwd, "surgery-probe.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
  const before = observations.find(entry => entry.event === "before-trim");
  const after = observations.find(entry => entry.event === "compacted");
  assert.equal(before?.reason, "threshold");
  assert.ok(after && after.size < before.size, "the native handler trims the persisted session");
  assert.equal(after.persistedContextUnchanged, true);
  const messages = result.providerRequests[2].messages;
  assert.ok(messages.some(message => content(message).includes("trimmed checkpoint 2701")));
  assert.ok(messages.some(message => content(message).includes("queued notice 2701")));
  assert.ok(!messages.some(message => content(message).includes("historical evidence before the handoff")));
});
