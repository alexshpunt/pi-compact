import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, test } from "vitest";

import { loadSessionSurgeryConfig } from "../src/config.ts";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function workspace(): Promise<{ root: string; agentDir: string; cwd: string }> {
  const root = await mkdtemp(join(tmpdir(), "pi-session-surgery-config-"));
  temporaryDirectories.push(root);
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  await mkdir(join(agentDir, "extensions"), { recursive: true });
  await mkdir(join(cwd, ".pi"), { recursive: true });
  return { root, agentDir, cwd };
}

test("enables checkpoint surgery after compaction by default", async () => {
  const paths = await workspace();

  expect(loadSessionSurgeryConfig(paths.cwd, paths.agentDir, true)).toEqual({ autoAfterCompaction: true, contextWarningLevels: [20, 40, 60, 80, 85, 90, 95] });
});

test("lets a trusted project disable automatic checkpoint surgery", async () => {
  const paths = await workspace();
  await writeFile(join(paths.cwd, ".pi", "session-surgery.json"), '{"autoAfterCompaction":false}\n');

  expect(loadSessionSurgeryConfig(paths.cwd, paths.agentDir, true)).toEqual({ autoAfterCompaction: false, contextWarningLevels: [20, 40, 60, 80, 85, 90, 95] });
  expect(loadSessionSurgeryConfig(paths.cwd, paths.agentDir, false)).toEqual({ autoAfterCompaction: true, contextWarningLevels: [20, 40, 60, 80, 85, 90, 95] });
});

test("inherits levels globally and permits trusted project overrides and disabling", async () => {
  const paths = await workspace();
  await writeFile(join(paths.agentDir, "extensions", "session-surgery.json"), JSON.stringify({ contextWarningLevels: [10, 55, 99] }));
  await writeFile(join(paths.cwd, ".pi", "session-surgery.json"), JSON.stringify({ contextWarningLevels: [] }));
  expect(loadSessionSurgeryConfig(paths.cwd, paths.agentDir, false).contextWarningLevels).toEqual([10, 55, 99]);
  expect(loadSessionSurgeryConfig(paths.cwd, paths.agentDir, true).contextWarningLevels).toEqual([]);
});

test.each([[[0]], [[100]], [[10, 10]], [[50, 20]], [[1.5]], [["20"]], ["20,40"]])("rejects invalid context levels %j", async (levels) => {
  const paths = await workspace();
  await writeFile(join(paths.agentDir, "extensions", "session-surgery.json"), JSON.stringify({ contextWarningLevels: levels }));
  expect(() => loadSessionSurgeryConfig(paths.cwd, paths.agentDir, true)).toThrow(/contextWarningLevels/);
});

test("rejects invalid automatic surgery settings instead of guessing", async () => {
  const paths = await workspace();
  await writeFile(join(paths.agentDir, "extensions", "session-surgery.json"), '{"autoAfterCompaction":"yes"}\n');

  expect(() => loadSessionSurgeryConfig(paths.cwd, paths.agentDir, true)).toThrow(/autoAfterCompaction/);
});
