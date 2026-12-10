import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

export interface SessionMatch {
  source: string;
  lineNumber: number;
  startColumn: number;
  endColumn: number;
  matchedText: string;
  preview: string;
}

export async function searchSessionFile(
  file: string, source: string, query: string,
  options: { from?: number; limit?: number; caseSensitive?: boolean; wholeWord?: boolean; signal?: AbortSignal },
): Promise<{ matches: SessionMatch[]; nextLine?: number }> {
  options.signal?.throwIfAborted();
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(options.wholeWord ? `\\b${escaped}\\b` : escaped, options.caseSensitive ? "u" : "iu");
  const stream = createReadStream(file, { encoding: "utf8", signal: options.signal });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  const matches: SessionMatch[] = [];
  const limit = options.limit ?? 50;
  let lineNumber = 0;
  try {
    for await (const line of lines) {
      options.signal?.throwIfAborted();
      lineNumber++;
      if (lineNumber < (options.from ?? 1)) continue;
      const found = pattern.exec(line);
      if (!found) continue;
      if (matches.length === limit) return { matches, nextLine: lineNumber };
      const startColumn = found.index;
      const start = Math.max(0, startColumn - 100);
      const end = Math.min(line.length, startColumn + found[0].length + 100);
      matches.push({ source, lineNumber, startColumn, endColumn: startColumn + found[0].length,
        matchedText: found[0], preview: `${start ? "…" : ""}${line.slice(start, end)}${end < line.length ? "…" : ""}` });
    }
    return { matches };
  } finally {
    lines.close();
    stream.destroy();
  }
}
