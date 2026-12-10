import { describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ReadPlugin, ReadPreReadHandler } from "pi-agent-ide/api/read";
import { registerSessionResources } from "../src/session-resources.ts";

function installed(file: string) {
  let plugin: ReadPlugin | undefined;
  let start: ((_event: unknown, ctx: unknown) => void) | undefined;
  const pi = {
    events: { on: () => () => {}, emit: (name: string, request: { plugin?: ReadPlugin }) => {
      if (name === "pi-agent-read/plugin/register") plugin = request.plugin;
    } },
    on: (name: string, handler: typeof start) => { if (name === "session_start") start = handler; },
  } as unknown as ExtensionAPI;
  registerSessionResources(pi);
  start?.({}, { sessionManager: { getSessionFile: () => file } });
  let handler: ReadPreReadHandler | undefined;
  if (!plugin) throw new Error("Read plugin was not registered");
  plugin.setup({ addResolver: () => {}, addHandler: (registration: { handler: ReadPreReadHandler }) => { handler = registration.handler; }, describe: () => {} } as never);
  if (!handler) throw new Error("Read handler was not installed");
  return handler;
}

describe("session read resource", () => {
  it("reads a long line at a returned character position and resumes without losing text", async () => {
    const dir = await mkdtemp(join(tmpdir(), "session-window-resource-"));
    try {
      const file = join(dir, "s.jsonl");
      await writeFile(file, "a".repeat(70000) + "needle" + "b".repeat(70000) + "\n");
      const read = installed(file);
      const page = await read({ request: { path: "session:live?line=1&column=69900" }, resolverContext: { cwd: dir } });
      expect(page).toMatchObject({ kind: "return", result: { content: [{ text: expect.stringContaining("needle") }], details: { next: expect.stringMatching(/^session:live\?line=1&column=\d+$/) } } });
      if (page.kind !== "return") throw new Error("expected page");
      const next = (page.result.details as { next: string }).next;
      const continued = await read({ request: { path: next }, resolverContext: { cwd: dir } });
      expect(continued).toMatchObject({ kind: "return", result: { content: [{ text: expect.stringContaining("b") }] } });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it("returns requested live and archived windows with absolute line metadata", async () => {
    const dir = await mkdtemp(join(tmpdir(), "session-window-resource-"));
    try {
      const file = join(dir, "s.jsonl");
      await writeFile(file, 'one\nlive needle\nthree\n');
      await writeFile(join(dir, "s.archive.jsonl"), 'archive needle\n');
      const read = installed(file);
      const page = await read({ request: { path: "session:live", offset: 2, limit: 1 }, resolverContext: { cwd: dir } });
      expect(page).toMatchObject({ kind: "return", result: { details: { startLine: 2, endLine: 2 } } });
      if (page.kind !== "return") throw new Error("expected page");
      expect(page.result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("live needle") });
      const archive = await read({ request: { path: "session:archive", offset: 1, limit: 1 }, resolverContext: { cwd: dir } });
      expect(archive).toMatchObject({ kind: "return", result: { content: [{ text: expect.stringContaining("archive needle") }] } });
      const invalid = await read({ request: { path: "session:live", offset: -1 }, resolverContext: { cwd: dir } });
      expect(invalid).toMatchObject({ kind: "return", result: { isError: true } });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
