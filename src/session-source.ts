import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerSource, SourceError } from "pi-agent-ide/api/source";

/** Gives scripts the file of the current session and the entries that compaction removed from it. */
export function registerSessionSource(pi: ExtensionAPI): void {
  let currentFile: () => string | undefined = () => undefined;
  pi.on("session_start", (_event, ctx) => {
    currentFile = () => ctx.sessionManager.getSessionFile();
  });

  const fileOf = (address: string): string => {
    const live = currentFile();
    if (!live?.endsWith(".jsonl")) throw new SourceError(`${address}: this session has no file.`, "refused");
    if (address === "session:live") return live;
    if (address === "session:archive") return live.replace(/\.jsonl$/, ".archive.jsonl");
    throw new SourceError(`${address}: use session:live or session:archive.`, "refused");
  };

  void registerSource(pi, {
    scheme: "session:",
    example: "session:live",
    read: async (address) => {
      // Every other address has a file.
      if (address !== "session:") return fileOf(address);
      return `session:live     this session: ${fileOf("session:live")}
session:archive  the entries that compaction removed: ${fileOf("session:archive")}

Each line is one entry as JSON. A session can be large, so select lines:
await read("session:archive", { filter: line => line.includes("words"), map: line => line.slice(0, 300) })
`;
    },
    file: async (address) => (address === "session:" ? undefined : fileOf(address)),
  });
}
