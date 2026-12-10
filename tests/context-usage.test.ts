import { readFile } from "node:fs/promises";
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

test("completed turns never add context reminders at former warning levels", async () => {
  const { handlers } = setup();
  const startup = { cwd: "/tmp", isProjectTrusted: () => false, sessionManager: { getEntries: () => [] } };
  for (const handler of handlers.get("session_start") ?? []) await handler({}, startup);
  for (const percent of [20, 40, 60, 80, 85, 90, 95, 100]) {
    const event = { outcome: "completed", entries: [] };
    const ctx = { getContextUsage: () => ({ percent }), sessionManager: { getBranch: () => [] } };
    for (const handler of handlers.get("turn_end") ?? []) {
      const result = await handler(event, ctx);
      expect(result?.entries ?? event.entries).toEqual([]);
      expect(result?.continue).not.toBe(true);
    }
  }
});
