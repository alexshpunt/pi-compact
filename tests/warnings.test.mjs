import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { PiIntegrationTest, assistantMessage, getToolResultText, text, toolCall } from "pi-coding-agent-test";

const extension = fileURLToPath(new URL("../index.ts", import.meta.url));
const artifactsDir = fileURLToPath(new URL("../.tmp/test-runs", import.meta.url));
const call = (id, name, args) => assistantMessage([toolCall({ id, name, arguments: args })], { stopReason: "toolUse" });

test("context_usage is callable in a real Pi session", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "lpt-2540-context-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const result = await new PiIntegrationTest({
    testName: "context-usage", cwd, artifactsDir, extensions: [extension], tools: ["context_usage"],
    timeoutMs: 30000,
    conversation: [call("usage", "context_usage", {}), assistantMessage([text("Done.")])],
  }).run("Check context usage.");
  const output = getToolResultText(result, "usage");
  assert.match(output, /^Context: /);
  assert.match(output, /tokens (remaining|are unknown|\(.*remaining)/);
  assert.match(output, /Last compaction: none in this conversation\./);
});

test("context reminders are absent before and after compaction", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-warning-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, ".pi"));
  await writeFile(join(cwd, ".pi/settings.json"), JSON.stringify({ compaction: { enabled: false, keepRecentTokens: 0 } }));
  const result = await new PiIntegrationTest({
    testName: "context-warnings", cwd, artifactsDir, extensions: [extension, fileURLToPath(new URL("./fixtures/context-fill.ts", import.meta.url))], tools: ["fill_context", "compact"],
    isolateUserResources: false, environment: { PI_CODING_AGENT_DIR: join(cwd, "agent") }, timeoutMs: 30000,
    conversation: [
      call("large", "fill_context", { size: 420000 }),
      call("small", "fill_context", { size: 65000 }),
      call("small-again", "fill_context", { size: 1 }),
      call("checkpoint", "compact", { summary: "Continue the task." }),
      call("large-again", "fill_context", { size: 420000 }),
      assistantMessage([text("Done.")]),
    ],
  }).run("Read the files and compact.");
  const entries = result.traceEvents.filter((event) => event.type === "session_snapshot").at(-1).branch;
  const warnings = entries.filter((entry) => entry.type === "custom_message" && entry.customType === "context-warning");
  assert.equal(warnings.length, 0, "no context reminders are added");
  assert.ok(entries.some((entry) => entry.type === "compaction"), "compaction completed");
});
