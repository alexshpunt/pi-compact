import { randomUUID } from "node:crypto";
import { estimateTokens, getAgentDir, type ExtensionAPI, type ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import { createNativeCompactionAdapter } from "./native-compaction.js";
import { Type } from "typebox";
import registerSessionSurgery from "./src/index.ts";
import { loadSessionSurgeryConfig } from "./src/config.ts";
import { registerSessionResources } from "./src/session-resources.ts";
import { registerSessionRefusals } from "./src/session-refusals.ts";

function firstKeptEntryId(entries: ProjectedSessionEntry[], persistedIds: Set<string>, keepRecentTokens: number): string | null {
  // Only select persisted, visible message boundaries, never a tool result.
  const cutPoints = entries.flatMap((entry, index) =>
    persistedIds.has(entry.sourceEntry.id) && entry.sourceEntry.type !== "compaction" &&
    entry.messages.some((message) => ["user", "assistant", "bashExecution", "custom", "branchSummary", "compactionSummary"].includes(message.role))
      ? [index] : [],
  );
  if (cutPoints.length === 0) return null;

  let tokens = 0;
  let cutIndex = cutPoints[0];
  for (let i = entries.length - 1; i >= 0; i--) {
    const size = entries[i].messages.reduce((sum, message) => sum + estimateTokens(message), 0);
    if (size === 0) continue;
    tokens += size;
    if (tokens >= keepRecentTokens) {
      cutIndex = cutPoints.find((candidate) => candidate >= i) ?? cutPoints[cutPoints.length - 1];
      break;
    }
  }
  return entries[cutIndex].sourceEntry.id;
}

export default function compactExtension(pi: ExtensionAPI) {
  registerSessionSurgery(pi);
  registerSessionResources(pi);
  void registerSessionRefusals(pi);
  let adapter: ReturnType<typeof createNativeCompactionAdapter> | undefined;
  let pending: {
    summary: string; fresh: boolean; sessionId: string; instructions: string;
    running: boolean; aborted: boolean; signal?: AbortSignal; unregister?: () => void;
    resumeAutoCompaction: () => void;
  } | undefined;
  const clearPending = () => {
    pending?.unregister?.();
    pending?.resumeAutoCompaction();
    pending = undefined;
  };
  let warnedThreshold = 0;
  let lastCompactionId: string | undefined;
  let warningLevels: number[] = [];

  pi.on("session_start", (_event, ctx) => {
    warnedThreshold = 0;
    lastCompactionId = undefined;
    try {
      warningLevels = loadSessionSurgeryConfig(ctx.cwd, getAgentDir(), ctx.isProjectTrusted()).contextWarningLevels;
    } catch {
      // Session surgery reports the configuration error at startup.
      warningLevels = [];
    }
  });

  pi.on("turn_end", (event, ctx) => {
    if (event.outcome !== "completed" || pending !== undefined) return;
    const compaction = ctx.sessionManager.getBranch().slice().reverse().find((entry) => entry.type === "compaction");
    if (compaction?.id !== lastCompactionId) {
      warnedThreshold = 0;
      lastCompactionId = compaction?.id;
    }
    const percent = ctx.getContextUsage()?.percent;
    if (percent == null || !Number.isFinite(percent)) return;
    const threshold = Math.max(0, ...warningLevels.filter((level) => level <= percent));
    if (threshold <= warnedThreshold) return;
    warnedThreshold = threshold;
    const remaining = Math.max(0, Math.floor(100 - percent));
    return {
      entries: [...event.entries, {
        type: "custom_message", customType: "context-warning", display: false,
        content: `Context is ${Math.floor(percent)}% full; approximately ${remaining}% remains.`,
      }],
      continue: true,
    };
  });

  pi.registerTool({
    name: "context_usage",
    label: "Context usage",
    description: "Use context_usage to check how much context is in use, for example before deciding whether to compact or after a run of large outputs.",
    promptSnippet: "Check context usage and the last compaction",
    exposure: "model-only",
    parameters: Type.Object({}),
    async execute(_id, _params, _signal, _onUpdate, ctx) {
      const usage = ctx.getContextUsage();
      const window = usage?.contextWindow ?? ctx.model?.contextWindow;
      const format = (number: number) => Math.round(number).toLocaleString("en-US");
      const context = usage?.tokens != null && usage.percent != null && window != null
        ? `Context: approximately ${format(usage.tokens)} / ${format(window)} tokens (${Math.floor(usage.percent)}% full; ${format(Math.max(0, window - usage.tokens))} tokens remaining).`
        : window != null
          ? `Context: usage and remaining tokens are unknown; window size is ${format(window)} tokens.`
          : "Context: usage, remaining tokens and window size are unknown.";
      const branch = ctx.sessionManager.getBranch();
      const index = branch.length - 1 - [...branch].reverse().findIndex((entry) => entry.type === "compaction");
      const hasCompaction = index < branch.length;
      const last = !hasCompaction ? "Last compaction: none in this conversation." : (() => {
        const timestamp = new Date(branch[index].timestamp).toISOString().slice(0, 16).replace("T", " ");
        const messages = branch.slice(index + 1).filter((entry) => entry.type === "message").length;
        return `Last compaction: ${timestamp} UTC; ${messages} messages since.`;
      })();
      return { content: [{ type: "text", text: `${context}\n${last}` }], details: {} };
    },
  });

  pi.registerTool({
    name: "compact",
    label: "Compact",
    description: "Use compact to replace stale context with your summary and continue the task. Call it directly, by itself, after every milestone, when stale output piles up, and before switching tasks. Earlier work stays readable and searchable through session:live and session:archive; read session:guide for details.",
    promptSnippet: "Compact stale context and continue from your summary",
    promptGuidelines: [
      "Call compact after every milestone, such as after planning before implementation or after implementation before testing. Also call it when stale output piles up, such as long logs, repeated notices or a finished investigation, and before switching tasks. Don't wait for the context to fill or for someone to ask.",
      "Write a concise summary of what is needed to continue; omit generic instructions available elsewhere.",
    ],
    exposure: "model-only",
    executionMode: "sequential",
    parameters: Type.Object({
      summary: Type.String({ description: "Write what is needed to continue: the goal, progress, decisions, next action and important task-specific facts. Omit generic instructions available elsewhere." }),
      fresh: Type.Optional(Type.Boolean({ description: "true starts the next step from the summary alone. Use it when the next stage needs a clean context, such as reviewing your own work with fresh eyes. Default: false." })),
    }),
    async execute(_id, { summary, fresh }, _signal, _onUpdate, ctx) {
      if (!summary.trim()) throw new Error("The summary must not be empty.");
      if (pending !== undefined) throw new Error("A compaction is already scheduled.");
      adapter ??= createNativeCompactionAdapter();
      pending = {
        summary, fresh: fresh === true, sessionId: ctx.sessionManager.getSessionId(),
        instructions: `pi-compact:${randomUUID()}`, running: false, aborted: false,
        resumeAutoCompaction: adapter.suspendAutoCompaction(),
      };
      return {
        content: [{ type: "text", text: "Compaction scheduled. This run will continue from your summary." }],
        details: { status: "scheduled" },
        terminate: true,
      };
    },
  });

  pi.on("agent_settled", (event, ctx) => {
    const operation = pending;
    if (!operation || !adapter) return;
    if (event.aborted || ctx.sessionManager.getSessionId() !== operation.sessionId) {
      clearPending();
      return;
    }
    if (operation.running) return;
    operation.running = true;
    const isCurrent = () => pending === operation && ctx.sessionManager.getSessionId() === operation.sessionId;
    const finish = () => {
      const current = isCurrent();
      if (pending === operation) clearPending();
      return current;
    };
    operation.unregister = adapter.schedule(ctx.sessionManager, {
      instructions: operation.instructions,
      summary: operation.summary,
      isCurrent,
      prepare(session, tokensBefore, signal) {
        operation.signal = signal;
        let firstKept: string | null = null;
        if (!operation.fresh) {
          const settings = session.settingsManager.getCompactionSettings(session.model);
          const persistedIds = new Set(session.sessionManager.getBranch().map((entry) => entry.id));
          firstKept = firstKeptEntryId(session.sessionManager.buildSessionProjection().entries, persistedIds, settings.keepRecentTokens);
        }
        // An inert custom entry is a supported string boundary with no model messages.
        // It lets native compaction retain no history without a nullable SDK result.
        firstKept ??= session.sessionManager.appendCustomEntry("compact-retain-none");
        return { summary: operation.summary, firstKeptEntryId: firstKept, tokensBefore };
      },
    });
    ctx.compact({
      customInstructions: operation.instructions,
      onComplete() {
        if (!finish()) return;
        if (operation.signal?.aborted) return;
        pi.sendMessage({
          customType: "compact-continuation", content: "Continue the unfinished task described in the summary.", display: false,
        }, { triggerTurn: true, deliverAs: "followUp" });
      },
      onError(error) {
        if (!finish()) return;
        if (operation.aborted) return;
        pi.sendMessage({
          customType: "compact-error", content: `Compaction failed: ${error.message}. Check the current session state before continuing.`, display: false,
        }, { triggerTurn: true, deliverAs: "followUp" });
      },
    });
  });

  // Enable native before-compaction dispatch. The scoped SDK adapter supplies the
  // authored result after every registered handler has had the chance to cancel.
  pi.on("session_before_compact", () => {});
  pi.on("session_compact_failed", (event) => {
    if (pending?.running) pending.aborted = event.aborted;
  });
  pi.on("session_shutdown", () => {
    clearPending();
    adapter?.dispose();
    adapter = undefined;
    warnedThreshold = 0;
    lastCompactionId = undefined;
  });
}
