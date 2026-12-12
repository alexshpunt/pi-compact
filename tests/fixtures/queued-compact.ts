import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { AgentSession, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function queuedCompact(pi: ExtensionAPI) {
  pi.on("tool_result", (event, ctx) => {
    if (event.toolName !== "compact") return;
    pi.sendMessage({ customType: "queued-compact-test", content: "queued notice 2701", display: false }, { deliverAs: "followUp" });
    appendFileSync(join(ctx.cwd, "queue-events.jsonl"), JSON.stringify({ type: "queued" }) + "\n");
  });
  pi.on("session_before_compact", (_event, ctx) => {
    if (process.env.PI_COMPACT_QUEUE_CANCEL !== "1") return;
    appendFileSync(join(ctx.cwd, "queue-events.jsonl"), JSON.stringify({ type: "cancelled" }) + "\n");
    return { cancel: true };
  });
  let compacted = false;
  let cwd = "";
  pi.on("session_start", (_event, ctx) => { cwd = ctx.cwd; });
  // Read the effective SDK setting at the real next-request boundary, not the persisted configuration.
  const prototype = AgentSession.prototype as unknown as {
    _compactBeforeNextAssistantResponse(this: AgentSession, context: unknown): Promise<unknown>;
  };
  const boundary = prototype._compactBeforeNextAssistantResponse;
  prototype._compactBeforeNextAssistantResponse = async function (context) {
    if (compacted) appendFileSync(join(cwd, "queue-events.jsonl"), JSON.stringify({ type: "next-turn", enabled: this.settingsManager.getCompactionEnabled() }) + "\n");
    return boundary.call(this, context);
  };
  pi.on("session_compact", (event, ctx) => {
    compacted = true;
    appendFileSync(join(ctx.cwd, "queue-events.jsonl"), JSON.stringify({ type: "compacted", id: event.compactionEntry.id, reason: event.reason }) + "\n");
  });
}
