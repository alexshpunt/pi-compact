import { describe, expect, test } from "vitest";
import { buildCompactionCheckpoint, parseSession, type SessionEntry } from "../src/session.ts";

function session(checkpoint?: Record<string, unknown>, extras: SessionEntry[] = []) {
  const entries: SessionEntry[] = [
    { type: "session", id: "session", version: 3, timestamp: "2026-01-01T00:00:00Z", cwd: "/tmp" },
    { type: "custom", id: "a", parentId: null, customType: "owned", data: 1 },
    { type: "custom", id: "b", parentId: "a", customType: "other", data: 2 },
    { type: "message", id: "boundary", parentId: "b", message: { role: "user", content: "keep", timestamp: 1 } },
    { type: "compaction", id: "compact", parentId: "boundary", firstKeptEntryId: "boundary", summary: "summary", tokensBefore: 1 },
  ];
  if (checkpoint) entries.push({ type: "custom", id: "checkpoint", parentId: "compact", customType: "pi-compact:checkpoint", data: checkpoint });
  entries.push(...extras);
  return parseSession(Buffer.from(entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n"), "test");
}
const valid = { version: 1, owner: "owner", types: ["owned"], covers: ["a"], state: { value: 1 } };
const ids = (s: ReturnType<typeof session>) => buildCompactionCheckpoint(s).entries.map((entry) => entry.id);

describe("extension checkpoints", () => {
  test("removes only explicitly covered records and keeps the checkpoint and other extensions", () => {
    expect(ids(session(valid))).toEqual(["b", "boundary", "compact", "checkpoint"]);
  });
  test.each([
    ["missing", undefined],
    ["unknown version", { ...valid, version: 2 }],
    ["missing state", { version: 1, owner: "owner", types: ["owned"], covers: ["a"] }],
    ["wrong type", { ...valid, types: ["other"] }],
    ["unknown ID", { ...valid, covers: ["a", "absent"] }],
    ["duplicate ID", { ...valid, covers: ["a", "a"] }],
    ["future entry", { ...valid, covers: ["future"] }],
  ])("retains records for %s checkpoint", (_name, data) => {
    expect(ids(session(data, [{ type: "custom", id: "future", parentId: data ? "checkpoint" : "compact", customType: "owned", data: 3 }]))).toContain("a");
  });
  test("does not let a checkpoint cover a record on another branch", () => {
    const parsed = session({ ...valid, covers: ["b", "off"] });
    parsed.entries[1].customType = "owned";
    parsed.entries.splice(2, 0, { type: "custom", id: "off", parentId: "a", customType: "owned", data: 4 });
    expect(ids(parsed)).toContain("b");
    expect(ids(parsed)).not.toContain("off");
  });
  test("does not remove records inside the model-visible tail", () => {
    const parsed = session({ ...valid, covers: ["a", "visible"] }, [
      { type: "custom", id: "visible", parentId: "compact", customType: "owned", data: 3 },
    ]);
    // Put the checkpoint after the record it covers.
    const [cp] = parsed.entries.splice(4, 1);
    parsed.entries[4].parentId = "compact";
    cp.parentId = "visible";
    parsed.entries.push(cp);
    expect(ids(parsed)).toContain("visible");
  });
  test("does not use a checkpoint written after synchronous preparation", () => {
    const parsed = session(valid);
    expect(buildCompactionCheckpoint(parsed, new Set()).entries.map((entry) => entry.id)).toContain("a");
    expect(buildCompactionCheckpoint(parsed, new Set(["checkpoint"])).entries.map((entry) => entry.id)).not.toContain("a");
  });
  test("supersedes an older checkpoint even when its covered records have already been archived", () => {
    const parsed = session({ ...valid, covers: ["previously-archived"] }, [
      { type: "custom", id: "new", parentId: "checkpoint", customType: "pi-compact:checkpoint", data: { ...valid, covers: [] } },
    ]);
    expect(ids(parsed)).not.toContain("checkpoint");
    expect(ids(parsed)).toContain("new");
  });
  test("does not supersede an earlier checkpoint with an invalid declaration", () => {
    const parsed = session(valid, [
      { type: "custom", id: "invalid", parentId: "checkpoint", customType: "pi-compact:checkpoint", data: { ...valid, covers: ["absent"] } },
    ]);
    expect(ids(parsed)).toContain("checkpoint");
  });
  test("preserves checkpoints of unknown versions", () => {
    const parsed = session({ ...valid, version: 2 }, [
      { type: "custom", id: "new", parentId: "checkpoint", customType: "pi-compact:checkpoint", data: { ...valid, covers: [] } },
    ]);
    expect(ids(parsed)).toContain("checkpoint");
  });
  test("remaps a compaction boundary that is a superseded checkpoint", () => {
    const parsed = session(valid, [
      { type: "custom", id: "new", parentId: "compact", customType: "pi-compact:checkpoint", data: { ...valid, covers: [] } },
    ]);
    const [old] = parsed.entries.splice(4, 1);
    const compact = parsed.entries[3];
    old.parentId = "boundary";
    compact.parentId = old.id;
    compact.firstKeptEntryId = old.id;
    parsed.entries.splice(3, 0, old);
    const result = buildCompactionCheckpoint(parsed);
    expect(result.entries.map((entry) => entry.id)).not.toContain("checkpoint");
    expect(result.entries.find((entry) => entry.id === "compact")?.firstKeptEntryId).toBe("compact");
  });
  test("covers active records shared with an archived branch", () => {
    const parsed = session(valid);
    parsed.entries.splice(2, 0, { type: "custom", id: "off", parentId: "a", customType: "owned", data: "other branch" });
    const result = buildCompactionCheckpoint(parsed);
    expect(result.entries.map((entry) => entry.id)).not.toContain("a");
    expect(result.entries.map((entry) => entry.id)).not.toContain("off");
    expect(result.entries.map((entry) => entry.id)).toContain("checkpoint");
  });
});
