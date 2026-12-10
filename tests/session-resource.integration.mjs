import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PiIntegrationTest, assistantMessage, getToolExecution, getToolExecutionDetails, getToolResultText, getSystemPrompt, text, toolCall } from "pi-coding-agent-test";

const root = fileURLToPath(new URL("../", import.meta.url));
const probe = fileURLToPath(new URL("./fixtures/session-resource-probe.ts", import.meta.url));
const call = (id, name, args) => assistantMessage([toolCall({ id, name, arguments: args })], { stopReason: "toolUse" });

test("Pi reads and searches its own live session and archived history without permitting mutations", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "session-resource-pi-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const fixture = process.env.SESSION_RESOURCE_ARCHIVE_FIXTURE ?? join(cwd, "archive-fixture.jsonl");
  const marker = process.env.SESSION_RESOURCE_MARKER ?? "session-probe-2541";
  const line = Number(process.env.SESSION_RESOURCE_MARKER_LINE ?? 1);
  assert.ok(Number.isSafeInteger(line) && line > 0);
  const localFixture = !process.env.SESSION_RESOURCE_ARCHIVE_FIXTURE;
  if (localFixture) await writeFile(fixture, [JSON.stringify({ padding: "x".repeat(70000), marker }), ...Array.from({ length: 60 }, (_, i) => JSON.stringify({ entry: i + 2, padding: "y".repeat(1000) }))].join("\n") + "\n");
  await writeFile(join(cwd, "out"), "keep");
  const result = await new PiIntegrationTest({
    testName: "session-resource", cwd, artifactsDir: join(root, ".tmp/test-runs"),
    extensions: [process.env.SESSION_RESOURCE_IDE ?? join(root, "node_modules/pi-agent-ide"), root, probe],
    tools: ["read", "search", "write", "insert", "replace", "delete", "copy", "move"],
    rawMode: false, isolateUserResources: false, environment: { PI_CODING_AGENT_DIR: join(cwd, "agent"), SESSION_RESOURCE_ARCHIVE_FIXTURE: fixture },
    conversation: [
      call("live", "read", { path: "session:live", offset: 1, limit: 1 }),
      call("search", "search", { path: "session:archive", query: marker }),
      call("archive", "read", { path: "session:archive", offset: line, limit: 1 }),
      ...(!localFixture ? [
        call("real-hit", "read", { path: `session:archive?line=${line}&column=0` }),
        call("real-limit", "read", { path: `session:archive?line=${line}&column=0`, limit: 2 }),
        call("real-offset", "read", { path: `session:archive?line=${line}&column=1`, offset: line + 1, limit: 1 }),
      ] : []),
      ...(localFixture ? [
        call("long-line", "read", { path: "session:archive?line=1&column=69900" }),
        call("capped-hit", "read", { path: "session:archive?line=1&column=0" }),
        call("hit-limit", "read", { path: "session:archive?line=1&column=69900", limit: 2 }),
        call("hit-offset", "read", { path: "session:archive?line=1&column=69900", offset: 2, limit: 1 }),
        call("ordinary-window", "read", { path: "session:archive", offset: 2 }),
      ] : []),
      ...[ ["write", { path: "session:live", content: "no" }], ["insert", { path: "session:archive", after: "x", text: "no" }], ["replace", { path: "session:live", at: "x", text: "no" }], ["delete", { path: "session:archive" }], ["copy", { path: "session:archive", target: "out" }], ["move", { path: "out", target: "session:live" }] ].map(([name, args]) => call(`refuse-${name}`, name, args)),
      assistantMessage([text("Done")]),
    ], timeoutMs: 60000,
  }).run("Inspect session history.");
  assert.equal(result.exitCode, 0);
  assert.equal(getToolExecution(result, "archive").isError, false);
  if (localFixture) {
    assert.match(getToolResultText(result, "search"), /session:archive\?line=1&column=\d+/);
    assert.match(getToolResultText(result, "long-line"), new RegExp(marker));
    assert.doesNotMatch(getToolResultText(result, "long-line"), /"entry":2/);
    assert.match(getToolExecutionDetails(getToolExecution(result, "capped-hit")).next, /^session:archive\?line=1&column=\d+$/);
    assert.ok(Buffer.byteLength(getToolResultText(result, "capped-hit")) < 66000);
    assert.match(getToolResultText(result, "hit-limit"), /"entry":2/);
    assert.equal(getToolExecution(result, "hit-offset").isError, false);
    assert.match(getToolResultText(result, "hit-offset"), /"entry":2/);
    assert.equal(getToolExecutionDetails(getToolExecution(result, "ordinary-window")).endLine, 51);
  } else {
    assert.match(getToolResultText(result, "archive"), new RegExp(marker));
    assert.match(getToolResultText(result, "real-hit"), new RegExp(`Lines ${line}–${line}:`));
    assert.match(getToolResultText(result, "real-limit"), new RegExp(`Lines ${line}–${line + 1}:`));
    assert.equal(getToolExecution(result, "real-offset").isError, false);
    assert.match(getToolResultText(result, "real-offset"), new RegExp(`Lines ${line + 1}–${line + 1}:`));
  }
  assert.match(getToolResultText(result, "search"), new RegExp(`session:archive:${line}:`));
  assert.equal(getToolExecution(result, "live").isError, false);
  const failures = [];
  for (const name of ["write", "insert", "replace", "delete", "copy", "move"]) {
    assert.equal(getToolExecution(result, `refuse-${name}`).isError, true, name);
    const code = name === "write" ? "SESSION_EDIT_READ_ONLY" : ["insert", "replace"].includes(name) ? "Resolver session-read-only failed" : `SESSION_${name.toUpperCase()}_READ_ONLY`;
    if (!getToolResultText(result, `refuse-${name}`).includes(code)) failures.push(`${name}: ${getToolResultText(result, `refuse-${name}`)}`);
  }
  assert.deepEqual(failures, []);
  assert.equal(await readFile(join(cwd, "out"), "utf8"), "keep");
  assert.ok(!getSystemPrompt(result).includes(marker));
});
