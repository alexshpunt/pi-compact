import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PiIntegrationTest, assistantMessage, text, toolCall } from "pi-coding-agent-test";

const fixture = fileURLToPath(new URL("./fixtures/checkpoint-probe.ts", import.meta.url));
const pi = process.env.PI_COMPACT_TEST_PI ?? "pi";
const call = (id, name, args) => assistantMessage([toolCall({ id, name, arguments: args })], { stopReason: "toolUse" });
const jsonLines = (value) => value.trimEnd().split("\n").filter(Boolean).map(JSON.parse);

async function workspace(t) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-checkpoint-integration-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, ".pi"));
  await writeFile(join(cwd, ".pi/settings.json"), JSON.stringify({ compaction: { enabled: false, keepRecentTokens: 200 } }));
  await writeFile(join(cwd, "history.txt"), "Checkpoint integration history.\n".repeat(500));
  return cwd;
}

async function runPi(cwd, rounds, sessionCopy) {
  return new PiIntegrationTest({
    testName: sessionCopy ? "checkpoint-large-session" : "checkpoint-branched-session",
    cwd,
    // Artifacts can contain real session history; keep them in the private workspace and delete it.
    artifactsDir: join(cwd, "artifacts"),
    extensions: [fixture],
    tools: ["read"],
    rawMode: false,
    isolateUserResources: false,
    piCommand: pi,
    environment: {
      PI_CODING_AGENT_DIR: join(cwd, "agent"),
      PI_CHECKPOINT_ROUNDS: String(rounds),
      ...(sessionCopy && { PI_CHECKPOINT_SESSION_COPY: sessionCopy }),
    },
    timeoutMs: 120000,
    conversation: [
      ...Array.from({ length: rounds }, (_, round) => [
        call(`history-${round}`, "read", { path: "history.txt" }),
        assistantMessage([text(`Round ${round} completed.`)]),
        assistantMessage([text(`Compacted history ${round}.`)]),
        ...(round > 0 ? [assistantMessage([text(`Turn prefix ${round}.`)])] : []),
      ]).flat(),
      assistantMessage([text("Finished.")]),
    ],
  }).run("Read history.txt and finish.");
}

async function verifyArchive(cwd) {
  const before = (await readFile(join(cwd, "checkpoint-before.jsonl"), "utf8")).trimEnd().split("\n");
  const final = await readFile(join(cwd, "checkpoint-final.jsonl"), "utf8");
  const archive = await readFile(join(cwd, "checkpoint-archive.jsonl"), "utf8");
  const present = new Set(`${final}${archive}`.trimEnd().split("\n"));
  for (const line of before) assert.ok(present.has(line), `entry ${JSON.parse(line).id ?? "header"} must remain byte-for-byte`);
  return { entries: jsonLines(final), before, archive };
}

/** Start another real Pi process with --session and read the participant's startup state. */
async function resume(cwd, sessionFile) {
  const child = spawn(pi, ["--mode", "rpc", "--session", sessionFile, "--no-extensions", "-e", fixture], {
    cwd,
    env: { ...process.env, PI_CODING_AGENT_DIR: join(cwd, "agent"), PI_CHECKPOINT_ROUNDS: "0", PI_CHECKPOINT_SESSION_COPY: "" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "";
  let errors = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (part) => { output += part; });
  child.stderr.on("data", (part) => { errors += part; });
  child.stdin.write(JSON.stringify({ id: "resume-check", type: "get_state" }) + "\n");
  const result = await new Promise((resolve, reject) => {
    let response;
    const timer = setTimeout(() => { child.kill(); reject(new Error("Resumed Pi did not exit within 30 seconds")); }, 30000);
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.stdout.on("data", () => {
      if (response) return;
      response = output.split("\n").filter(Boolean).flatMap((line) => {
        try { return [JSON.parse(line)]; } catch { return []; }
      }).find((message) => message.id === "resume-check");
      if (response) child.stdin.end();
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (!response || code !== 0) reject(new Error(`Resumed Pi exited ${code}: ${errors}`));
      else resolve(response);
    });
  });
  assert.equal(result.success, true);
  return result.data;
}

test("three compactions archive side branches and superseded checkpoints, then restore each owner on resume", async (t) => {
  const cwd = await workspace(t);
  const result = await runPi(cwd, 3);
  assert.equal(result.exitCode, 0);
  const observations = jsonLines(await readFile(join(cwd, "checkpoint-observations.jsonl"), "utf8"));
  const checkpoints = observations.filter((item) => item.event === "checkpoint");
  assert.equal(checkpoints.length, 3);
  assert.ok(checkpoints.every((item) => item.covered > 0));
  assert.equal(checkpoints.at(-1).count, 3);
  assert.equal(checkpoints.at(-1).secondCount, 3);
  const { entries, archive } = await verifyArchive(cwd);
  assert.ok(entries.some((entry) => entry.customType === "unrelated-state" && entry.data?.marker === "unrelated-must-survive"));
  assert.ok(!entries.some((entry) => entry.customType === "other-branch-state"));
  const archived = jsonLines(archive);
  assert.ok(archived.some((entry) => entry.customType === "other-branch-state" && entry.data?.marker === "off-branch-must-survive"));
  assert.equal(entries.filter((entry) => entry.customType === "herdr-replica").length, 0);
  for (const owner of ["test-owner", "second-owner"]) {
    const liveCheckpoints = entries.filter((entry) => entry.customType === "pi-compact:checkpoint" && entry.data?.owner === owner);
    const oldCheckpoints = archived.filter((entry) => entry.customType === "pi-compact:checkpoint" && entry.data?.owner === owner);
    assert.equal(liveCheckpoints.length, 1, `${owner} keeps only its latest checkpoint`);
    assert.equal(liveCheckpoints[0].data.state.count, 3);
    assert.equal(oldCheckpoints.length, 2, `${owner}'s earlier checkpoints are archived`);
    assert.deepEqual(oldCheckpoints.map((entry) => entry.data.state.count), [1, 2]);
  }
  const state = await resume(cwd, join(cwd, "checkpoint-final.jsonl"));
  assert.equal(state.sessionId, observations[0].sessionId);
  const resumed = jsonLines(await readFile(join(cwd, "checkpoint-observations.jsonl"), "utf8")).filter((item) => item.event === "startup");
  assert.equal(resumed.at(-1).restored, 3, "first participant restored its state in the new Pi process");
  assert.equal(resumed.at(-1).secondRestored, 3, "second participant restored its state in the new Pi process");
});

test("a real session copy shrinks with a participant and resumes", { skip: !process.env.PI_COMPACT_LARGE_SESSION }, async (t) => {
  const cwd = await workspace(t);
  const source = await readFile(process.env.PI_COMPACT_LARGE_SESSION, "utf8");
  const lines = source.trimEnd().split("\n");
  const header = JSON.parse(lines[0]);
  // Pi uses the session cwd on resume; this test must never enter or write to the original workspace.
  header.cwd = cwd;
  lines[0] = JSON.stringify(header);
  const copy = join(cwd, "large-copy.jsonl");
  await writeFile(copy, `${lines.join("\n")}\n`);
  const result = await runPi(cwd, 1, copy);
  assert.equal(result.exitCode, 0);
  const observations = jsonLines(await readFile(join(cwd, "checkpoint-observations.jsonl"), "utf8"));
  const checkpoint = observations.find((item) => item.event === "checkpoint");
  assert.ok(checkpoint.covered > 0, "real Herdr records were covered");
  const before = observations.find((item) => item.event === "before");
  const after = observations.find((item) => item.event === "after");
  assert.ok(after.size < before.size, `${before.size} -> ${after.size}`);
  console.log(`Real-session checkpoint: ${before.size} -> ${after.size} bytes; ${checkpoint.covered} records covered`);
  await verifyArchive(cwd);
  const state = await resume(cwd, join(cwd, "checkpoint-final.jsonl"));
  assert.equal(state.sessionId, observations[0].sessionId);
  const starts = jsonLines(await readFile(join(cwd, "checkpoint-observations.jsonl"), "utf8")).filter((item) => item.event === "startup");
  assert.equal(starts.at(-1).restored, checkpoint.count);
});
