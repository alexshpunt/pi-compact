import { describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SearchPlugin, SearchResolver } from "pi-agent-ide/api/search";
import { registerSessionResources } from "../src/session-resources.ts";

function installed(file: string) {
  let plugin: SearchPlugin | undefined;
  let start: ((_event: unknown, ctx: unknown) => void) | undefined;
  const pi = {
    events: {
      on: () => () => {},
      emit: (name: string, request: { plugin?: SearchPlugin }) => {
        if (name === "pi-agent-search/plugin/register") plugin = request.plugin;
      },
    },
    on: (name: string, handler: typeof start) => { if (name === "session_start") start = handler; },
  } as unknown as ExtensionAPI;
  registerSessionResources(pi);
  start?.({}, { sessionManager: { getSessionFile: () => file } });
  let resolver: SearchResolver | undefined;
  if (!plugin) throw new Error("Search plugin was not registered");
  plugin.setup({ addResolver: (registration: { resolver: SearchResolver }) => { resolver = registration.resolver; }, describe: () => {} } as never);
  if (!resolver) throw new Error("Search resolver was not installed");
  return resolver;
}

describe("session search resource", () => {
  it("searches live and archive separately and resumes by line", async () => {
    const dir = await mkdtemp(join(tmpdir(), "session-resource-"));
    try {
      const file = join(dir, "s.jsonl");
      await writeFile(file, 'live needle\nlive needle\n');
      await writeFile(join(dir, "s.archive.jsonl"), 'archive needle\n');
      const resolver = installed(file);
      const context = { cwd: dir };
      const first = await resolver.tryResolve({ path: "session:live", query: "needle", limit: 1 }, context);
      expect(first.kind).toBe("resolved");
      if (first.kind !== "resolved") throw new Error("expected results");
      expect(first.payload).toMatchObject({ matches: [{ source: "session:live", lineNumber: 1 }], next: "session:live?from=2" });
      const next = await resolver.tryResolve({ path: "session:live?from=2", query: "needle" }, context);
      expect(next).toMatchObject({ kind: "resolved", payload: { matches: [{ source: "session:live", lineNumber: 2 }] } });
      const archive = await resolver.tryResolve({ path: "session:archive", query: "needle" }, context);
      expect(archive).toMatchObject({ kind: "resolved", payload: { matches: [{ source: "session:archive", lineNumber: 1 }] } });
      const unsupported = await resolver.tryResolve({ path: "session:archive", query: "regex:x" }, context);
      expect(unsupported).toMatchObject({ kind: "failed", error: { code: "SESSION_SEARCH_UNSUPPORTED" } });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
