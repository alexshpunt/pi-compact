import { copyFile } from "node:fs/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function sessionResourceProbe(pi: ExtensionAPI) {
  let copied = false;
  pi.on("before_agent_start", async (_event, ctx) => {
    if (copied) return;
    const source = process.env.SESSION_RESOURCE_ARCHIVE_FIXTURE;
    const session = ctx.sessionManager.getSessionFile();
    if (!source || !session) throw new Error("Archive fixture and persisted session are required");
    await copyFile(source, session.replace(/\.jsonl$/, ".archive.jsonl"));
    copied = true;
  });
}
