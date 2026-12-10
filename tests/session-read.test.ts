import { describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readSessionWindow } from "../src/session-read.ts";

describe("session line windows", () => {
  it("returns requested absolute lines without loading the remainder", async () => {
    const dir = await mkdtemp(join(tmpdir(), "session-read-"));
    try {
      const file = join(dir, "s.jsonl");
      await writeFile(file, 'one\ntwo\nthree\nfour\n');
      expect(await readSessionWindow(file, { offset: 2, limit: 2 })).toMatchObject({ text: 'two\nthree', startLine: 2, endLine: 3, truncated: false });
      expect(await readSessionWindow(file, { offset: 10, limit: 2 })).toMatchObject({ text: '', startLine: 10, endLine: 9 });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it("continues a truncated Unicode line without gaps or broken characters", async () => {
    const dir = await mkdtemp(join(tmpdir(), "session-read-"));
    try {
      const file = join(dir, "s.jsonl");
      const original = "😀".repeat(30000) + "end";
      await writeFile(file, original + "\n");
      const first = await readSessionWindow(file, { offset: 1, limit: 1 });
      expect(first.next).toBeDefined();
      const second = await readSessionWindow(file, { offset: first.next!.line, column: first.next!.column, limit: 1 });
      expect(first.text + second.text).toBe(original);
      expect(second.next).toBeUndefined();
      const middle = await readSessionWindow(file, { offset: 1, column: 1, limit: 1 });
      expect(middle.text.startsWith("😀")).toBe(true);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it("caps a huge line and reports truncation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "session-read-"));
    try {
      const file = join(dir, "s.jsonl");
      await writeFile(file, '😀'.repeat(30000) + '\nafter\n');
      const page = await readSessionWindow(file, { offset: 1, limit: 2 });
      expect(page.truncated).toBe(true);
      expect(page.endLine).toBe(1);
      expect(Buffer.byteLength(page.text)).toBeLessThanOrEqual(65536);
      expect(page.text).not.toContain('�');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
