import { appendFileSync, copyFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import register from "../../index.ts";

const CHECKPOINT = "pi-compact:checkpoint";
const OWNED = "herdr-replica";
const SECOND_OWNED = "second-owner-record";
const UNRELATED = "unrelated-state";

/** A tiny participant: checkpoint the count and IDs, not the delivered message payload. */
export default function checkpointProbe(pi: ExtensionAPI): void {
  let rounds = Number(process.env.PI_CHECKPOINT_ROUNDS ?? "0");
  let initialized = false;
  let branchCreated = false;
  let current: ExtensionContext | undefined;
  const log = (ctx: ExtensionContext, event: string, extra: object = {}) =>
    appendFileSync(join(ctx.cwd, "checkpoint-observations.jsonl"), JSON.stringify({ event, ...extra }) + "\n");

  function restored(ctx: ExtensionContext, owner = "test-owner"): number {
    const branch = ctx.sessionManager.getBranch();
    const checkpoint = branch.findLast((entry) => entry.type === "custom" && entry.customType === CHECKPOINT &&
      (entry.data as { owner?: string } | undefined)?.owner === owner);
    const state = checkpoint?.type === "custom" ? (checkpoint.data as { state?: { count?: unknown } } | undefined)?.state : undefined;
    return typeof state?.count === "number" ? state.count : 0;
  }

  pi.on("session_start", (_event, ctx) => {
    const copy = process.env.PI_CHECKPOINT_SESSION_COPY;
    if (copy) (ctx.sessionManager as SessionManager).setSessionFile(copy);
    current = ctx;
    log(ctx, "startup", { sessionId: ctx.sessionManager.getSessionId(), restored: restored(ctx), secondRestored: restored(ctx, "second-owner"), file: ctx.sessionManager.getSessionFile() });
  });

  pi.on("before_agent_start", (_event, ctx) => {
    if (process.env.PI_CHECKPOINT_SESSION_COPY || rounds <= 0) return;
    if (!initialized) {
      initialized = true;
      pi.appendEntry(UNRELATED, { marker: "unrelated-must-survive" });
      const manager = ctx.sessionManager as SessionManager;
      const anchor = manager.appendCustomEntry("branch-anchor", { marker: "shared" });
      manager.appendCustomEntry("other-branch-state", { marker: "off-branch-must-survive" });
      manager.branch(anchor);
      branchCreated = true;
    }
    pi.appendEntry(OWNED, { payload: "old-report-payload-".repeat(800), serial: rounds });
    pi.appendEntry(SECOND_OWNED, { serial: rounds });
  });

  pi.events.on("pi-compact:prepare-checkpoints", (value: unknown) => {
    const event = value as { ctx?: ExtensionContext; compactionId?: string };
    const ctx = event.ctx ?? current;
    if (!ctx || !event.compactionId) throw new Error("Missing checkpoint context");
    const branch = ctx.sessionManager.getBranch();
    const index = branch.findIndex((entry) => entry.id === event.compactionId);
    const compaction = branch[index];
    if (!compaction || compaction.type !== "compaction") throw new Error("Missing compaction");
    const boundary = Array.isArray((compaction as { retainedTail?: unknown }).retainedTail)
      ? index : branch.findIndex((entry) => entry.id === compaction.firstKeptEntryId);
    if (boundary < 0) throw new Error("Missing compaction boundary");
    const types = process.env.PI_CHECKPOINT_SESSION_COPY
      ? ["herdr-replica", "herdr-recovery", "herdr-helper-active"]
      : [OWNED];
    const covered = branch.slice(0, boundary).filter((entry) =>
      (entry.type === "custom" || entry.type === "custom_message") && types.includes(entry.customType),
    );
    const state = { count: restored(ctx) + covered.length };
    pi.appendEntry(CHECKPOINT, { version: 1, owner: "test-owner", types, covers: covered.map((entry) => entry.id), state });
    const secondCovered = branch.slice(0, boundary).filter((entry) =>
      entry.type === "custom" && entry.customType === SECOND_OWNED,
    );
    const secondCount = restored(ctx, "second-owner") + secondCovered.length;
    if (!process.env.PI_CHECKPOINT_SESSION_COPY) {
      pi.appendEntry(CHECKPOINT, { version: 1, owner: "second-owner", types: [SECOND_OWNED], covers: secondCovered.map((entry) => entry.id), state: { count: secondCount } });
    }
    log(ctx, "checkpoint", { covered: covered.length, count: state.count, secondCount, branchCreated });
  });

  pi.on("session_compact", (_event, ctx) => {
    const file = ctx.sessionManager.getSessionFile();
    if (!file) throw new Error("Session must be persisted");
    appendFileSync(join(ctx.cwd, "checkpoint-before.jsonl"), readFileSync(file, "utf8"));
    log(ctx, "before", { size: statSync(file).size });
  });

  register(pi);

  pi.on("session_compact", (_event, ctx) => {
    const file = ctx.sessionManager.getSessionFile();
    if (!file) throw new Error("Session must be persisted");
    log(ctx, "after", { size: statSync(file).size, restored: restored(ctx) });
  });

  pi.on("agent_settled", (_event, ctx) => {
    if (rounds <= 0) return;
    rounds -= 1;
    ctx.compact({ onComplete: () => pi.sendMessage({
      customType: "checkpoint-test-continuation",
      content: rounds > 0 ? "Read history.txt again." : "Finish the task.",
      display: false,
    }, { triggerTurn: true }) });
  });

  pi.on("session_shutdown", (_event, ctx) => {
    const file = ctx.sessionManager.getSessionFile();
    if (!file) return;
    if (file !== join(ctx.cwd, "checkpoint-final.jsonl")) copyFileSync(file, join(ctx.cwd, "checkpoint-final.jsonl"));
    const archive = file.replace(/\.jsonl$/, ".archive.jsonl");
    if (existsSync(archive)) copyFileSync(archive, join(ctx.cwd, "checkpoint-archive.jsonl"));
    log(ctx, "shutdown", { restored: restored(ctx), sessionId: ctx.sessionManager.getSessionId() });
  });
}
