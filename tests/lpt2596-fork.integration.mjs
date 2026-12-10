import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const fixture = fileURLToPath(new URL("./fixtures/fork-navigation-probe.ts", import.meta.url));
const extension = fileURLToPath(new URL("../index.ts", import.meta.url));
const pi = process.env.PI_COMPACT_TEST_PI ?? "pi";
const jsonLines = (value) => value.trimEnd().split("\n").map(JSON.parse);
const userText = (message) => message.role !== "user" ? "" : typeof message.content === "string"
  ? message.content
  : message.content.filter((part) => part.type === "text").map((part) => part.text).join("");

/** A small RPC client that waits for both command responses and completed agent turns. */
class PiRpc {
  constructor(cwd, sessionFile) {
    const args = ["--mode", "rpc", "--no-extensions", "-e", fixture, "-e", extension,
      "--provider", "fork-probe", "--model", "fork-probe",
      ...(sessionFile ? ["--session", sessionFile] : ["--session-dir", join(cwd, "sessions")])];
    this.child = spawn(pi, args, {
      cwd, env: { ...process.env, PI_CODING_AGENT_DIR: join(cwd, "agent") },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.pending = new Map();
    this.settled = [];
    this.sequence = 0;
    this.buffer = "";
    this.stderr = "";
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (part) => { this.stderr += part; });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (part) => {
      this.buffer += part;
      let end;
      while ((end = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 1);
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        if (event.id && this.pending.has(event.id)) {
          this.pending.get(event.id)(event);
          this.pending.delete(event.id);
        }
        if (event.type === "agent_settled") {
          for (const resolve of this.settled.splice(0)) resolve();
        }
      }
    });
    this.child.on("error", (error) => { this.error = error.message; });
    this.child.on("exit", (code) => {
      this.exitCode = code;
      for (const resolve of this.pending.values()) resolve({ success: false, error: `Pi exited ${code}: ${this.stderr}` });
      this.pending.clear();
    });
  }

  command(type, fields = {}) {
    if (this.exitCode !== undefined || this.error) return Promise.reject(new Error(`Pi exited: ${this.error ?? this.stderr}`));
    return new Promise((resolve, reject) => {
      const id = String(++this.sequence);
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${type} timed out: ${this.stderr}`)); }, 30000);
      this.pending.set(id, (response) => {
        clearTimeout(timer);
        if (response.success) resolve(response.data);
        else reject(new Error(`${type} failed: ${response.error}`));
      });
      this.child.stdin.write(`${JSON.stringify({ id, type, ...fields })}\n`);
    });
  }

  async prompt(message) {
    let timer;
    const settled = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`agent_settled timed out: ${this.stderr}`)), 30000);
      this.settled.push(() => { clearTimeout(timer); resolve(); });
    });
    try {
      const response = await this.command("prompt", { message });
      assert.equal(response.disposition, "started");
      await settled;
    } catch (error) {
      clearTimeout(timer);
      throw error;
    }
  }

  async close() {
    if (this.exitCode !== undefined) return;
    const finished = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.child.kill(); reject(new Error("Pi shutdown timed out")); }, 30000);
      this.child.once("exit", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(`Pi exited ${code}: ${this.stderr}`));
      });
    });
    this.child.stdin.end();
    await finished;
  }
}

test("tree navigation, compaction and fresh resume archive the abandoned branch", { timeout: 120000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-fork-trim-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, "agent"));
  await mkdir(join(cwd, "sessions"));
  await mkdir(join(cwd, ".pi"));
  await writeFile(join(cwd, ".pi", "settings.json"), JSON.stringify({
    compaction: { enabled: false, keepRecentTokens: 100 },
  }));
  await writeFile(join(cwd, "agent", "settings.json"), JSON.stringify({
    compaction: { enabled: false, keepRecentTokens: 100 },
  }));
  let process = new PiRpc(cwd);
  t.after(() => { if (process.child.exitCode === null) process.child.kill(); });
  await process.command("get_state");
  await process.prompt(`ROOT ${"original shared history ".repeat(3000)}`);
  await process.prompt(`ABANDONED-BRANCH ${"discarded branch content ".repeat(2000)}`);
  const state = await process.command("get_state");
  assert.ok(state.sessionFile);
  const beforeNavigation = (await process.command("get_entries")).entries;
  const abandoned = beforeNavigation.find((entry) => entry.type === "message" &&
    userText(entry.message).startsWith("ABANDONED-BRANCH"));
  assert.ok(abandoned, "the abandoned branch was persisted before navigating");

  const navigation = await process.command("prompt", { message: "/rewind-fork-probe" });
  assert.equal(navigation.disposition, "handled");
  await process.prompt(`ACTIVE-CONTINUATION ${"active history ".repeat(3000)}`);
  await process.prompt(`ACTIVE-FOLLOWUP ${"more active history ".repeat(3000)}`);
  const activeMessages = (await process.command("get_messages")).messages;
  assert.ok(activeMessages.some((message) => userText(message).startsWith("ACTIVE-CONTINUATION")));
  assert.ok(!activeMessages.some((message) => userText(message).startsWith("ABANDONED-BRANCH")),
    "navigation removed the abandoned branch from the active context");
  assert.ok((await process.command("get_entries")).entries.some((entry) => entry.id === abandoned.id));
  const before = await readFile(state.sessionFile, "utf8");
  await process.command("compact");
  const live = await readFile(state.sessionFile, "utf8");
  const archive = await readFile(state.sessionFile.replace(/\.jsonl$/, ".archive.jsonl"), "utf8");
  assert.ok(Buffer.byteLength(live) < Buffer.byteLength(before), "compaction trims the persisted session");
  assert.ok(!jsonLines(live).some((entry) => entry.id === abandoned.id), "the abandoned branch is not live");
  assert.ok(jsonLines(archive).some((entry) => entry.id === abandoned.id), "the abandoned branch is archived");
  const preserved = new Set(`${live}${archive}`.trimEnd().split("\n"));
  for (const line of before.trimEnd().split("\n").slice(1)) {
    assert.ok(preserved.has(line), "every original record remains byte for byte");
  }

  await process.close();
  process = new PiRpc(cwd, state.sessionFile);
  const resumed = await process.command("get_state");
  assert.equal(resumed.sessionId, state.sessionId);
  assert.ok(!(await process.command("get_entries")).entries.some((entry) => entry.id === abandoned.id));
  await process.prompt("RESUMED-MARKER");
  const messages = await process.command("get_messages");
  assert.ok(messages.messages.some((message) => userText(message) === "RESUMED-MARKER"));
  await process.close();
});
