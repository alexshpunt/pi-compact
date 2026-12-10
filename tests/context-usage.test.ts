import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import register from "../index.ts";

function setup() {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const tools = new Map<string, any>();
  const pi = {
    events: { on: () => () => {}, emit: () => {} },
    on(name: string, handler: (...args: any[]) => any) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand() {},
  } as unknown as ExtensionAPI;
  register(pi);
  return { handlers, tools };
}

test("compact exposes the approved guidance", async () => {
  const { tools } = setup();
  const tool = tools.get("compact");
  const baseline = JSON.parse(await readFile(new URL("./fixtures/compact-guidance.json", import.meta.url), "utf8"));
  expect({
    description: tool.description,
    promptSnippet: tool.promptSnippet,
    promptGuidelines: tool.promptGuidelines,
    summary: tool.parameters.properties.summary.description,
    fresh: tool.parameters.properties.fresh.description,
  }).toEqual(baseline);
});

test("context_usage reports the approved known and unknown results", async () => {
  const { tools } = setup();
  const tool = tools.get("context_usage");
  const branch = [
    { type: "compaction", id: "c", timestamp: "2026-12-09T19:00:00.000Z" },
    ...Array.from({ length: 24 }, () => ({ type: "message" })),
  ];
  const ctx = { getContextUsage: () => ({ tokens: 120000, contextWindow: 200000, percent: 60 }), sessionManager: { getBranch: () => branch } };
  const result = await tool.execute("id", {}, undefined, undefined, ctx);
  expect(result.content[0].text).toBe("Context: approximately 120,000 / 200,000 tokens (60% full; 80,000 tokens remaining).\nLast compaction: 2026-12-09 19:00 UTC; 24 messages since.");
  const unknown = await tool.execute("id", {}, undefined, undefined, { ...ctx, getContextUsage: () => ({ tokens: null, contextWindow: 200000, percent: null }), sessionManager: { getBranch: () => [] } });
  expect(unknown.content[0].text).toBe("Context: usage and remaining tokens are unknown; window size is 200,000 tokens.\nLast compaction: none in this conversation.");
});

test("notices each crossed level once and rearm after compaction", () => {
  const { handlers } = setup();
  let percent = 0;
  let branch: any[] = [];
  const ctx = { cwd: "/tmp", isProjectTrusted: () => false, getContextUsage: () => ({ percent }), sessionManager: { getBranch: () => branch } };
  const start = handlers.get("session_start")!.at(-1)!;
  start({}, ctx);
  const turn = handlers.get("turn_end")!.at(-1)!;
  const check = (value: number) => { percent = value; return turn({ outcome: "completed", entries: [] }, ctx); };
  expect(check(19)).toBeUndefined();
  for (const level of [20, 40, 60, 80, 85, 90, 95]) {
    expect(check(level)?.entries[0].content).toContain(`${level}% full`);
    expect(check(level)).toBeUndefined();
  }
  branch = [{ type: "compaction", id: "c" }];
  expect(check(20)?.entries[0].content).toContain("20% full");
});

test("trusted project warning levels control the notices", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "lpt-2540-levels-"));
  try {
    await mkdir(join(cwd, ".pi"));
    await writeFile(join(cwd, ".pi", "session-surgery.json"), JSON.stringify({ contextWarningLevels: [30, 70] }));
    const { handlers } = setup();
    let percent = 20;
    const ctx = { cwd, isProjectTrusted: () => true, getContextUsage: () => ({ percent }), sessionManager: { getBranch: () => [] } };
    handlers.get("session_start")!.at(-1)!({}, ctx);
    const turn = handlers.get("turn_end")!.at(-1)!;
    const check = () => turn({ outcome: "completed", entries: [] }, ctx);
    expect(check()).toBeUndefined();
    percent = 30;
    expect(check()?.entries[0].content).toContain("30% full");
    percent = 60;
    expect(check()).toBeUndefined();
    percent = 70;
    expect(check()?.entries[0].content).toContain("70% full");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
