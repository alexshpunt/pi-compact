import { writeFile } from "node:fs/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Gives the session an archive, as if a compaction had removed two entries. */
export default function sessionArchiveProbe(pi: ExtensionAPI) {
  pi.on("before_agent_start", async (_event, ctx) => {
    const session = ctx.sessionManager.getSessionFile();
    if (!session) throw new Error("The test needs a session with a file.");
    await writeFile(session.replace(/\.jsonl$/, ".archive.jsonl"), '{"marker":"other"}\n{"marker":"needle"}\n');
  });
}
