import { describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { searchSessionFile } from "../src/session-search.ts";

describe("session search", () => {
  it("finds lines and resumes without losing or repeating matches", async () => {
    const dir = await mkdtemp(join(tmpdir(), "session-search-"));
    try {
      const file = join(dir, "session.jsonl");
      await writeFile(file, 'first needle\nnot here\nNEEDLE again\nneedle last\n');
      const first = await searchSessionFile(file, "session:live", "needle", { limit: 2 });
      expect(first.matches.map((m) => m.lineNumber)).toEqual([1, 3]);
      expect(first.nextLine).toBe(4);
      const second = await searchSessionFile(file, "session:live", "needle", { limit: 2, from: first.nextLine });
      expect(second.matches.map((m) => m.lineNumber)).toEqual([4]);
      expect(second.nextLine).toBeUndefined();
      expect((await searchSessionFile(file, "session:live", "needle", { caseSensitive: true, wholeWord: true })).matches.map((m) => m.lineNumber)).toEqual([1, 4]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it("treats punctuation as literal text and reports absolute positions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "session-search-"));
    try {
      const file = join(dir, "session.jsonl");
      await writeFile(file, 'a.b and axb\n🚀 a.b\n');
      const result = await searchSessionFile(file, "session:archive", "a.b", {});
      expect(result.matches.map(({ lineNumber, startColumn, endColumn }) => [lineNumber, startColumn, endColumn])).toEqual([[1, 0, 3], [2, 3, 6]]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it("reports cancellation and missing archive separately", async () => {
    const controller = new AbortController(); controller.abort();
    await expect(searchSessionFile("/not-present", "session:archive", "x", { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    await expect(searchSessionFile("/not-present", "session:archive", "x", {})).rejects.toMatchObject({ code: "ENOENT" });
  });
});
