import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PiIntegrationTest, assistantMessage, getToolExecution, getToolResultText, text, toolCall } from "pi-coding-agent-test";

const root = fileURLToPath(new URL("../", import.meta.url));
const probe = fileURLToPath(new URL("./fixtures/session-archive-probe.ts", import.meta.url));

test("A script reads the current session and its archive, and cannot change them", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "session-source-pi-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const code = `
const reason = (promise) => promise.then(() => "done", (error) => error.message);
return JSON.stringify({
  help: await read("session:"),
  live: await read("session:live", { filter: line => line.includes("Inspect session history") }),
  archived: await read("session:archive", { filter: line => line.includes("needle"), map: line => JSON.parse(line).marker }),
  refused: [
    await reason(edit("session:live", () => "")),
    await reason(write("session:archive", "")),
    await reason(read("session:other")),
  ],
  kept: (await read("session:archive")).length,
});`;
  const run = await new PiIntegrationTest({
    testName: "session-source", cwd, artifactsDir: join(root, ".tmp/test-runs"),
    extensions: [join(root, "node_modules/pi-agent-ide"), "builtin:codemode", root, probe],
    tools: ["read", "edit", "codemode"],
    rawMode: false, isolateUserResources: false, environment: { PI_CODING_AGENT_DIR: join(cwd, "agent") },
    conversation: [
      assistantMessage([toolCall({ id: "script", name: "codemode", arguments: { code } })], { stopReason: "toolUse" }),
      assistantMessage([text("Done")]),
    ],
    timeoutMs: 60000,
  }).run("Inspect session history.");
  const output = getToolResultText(run, "script");
  assert.equal(getToolExecution(run, "script").isError, false, output);
  const result = JSON.parse(output.split("\n").at(-1));
  assert.match(result.help, /session:live .*\.jsonl\n/);
  assert.match(result.help, /session:archive .*\.archive\.jsonl\n/);
  assert.ok(result.live.length > 0);
  assert.deepEqual(result.archived, ["needle"]);
  for (const refusal of result.refused) assert.match(refusal, /session:/);
  assert.ok(result.kept > 0);
});
