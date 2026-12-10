import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

const MAX_PAGE_BYTES = 64 * 1024;

function utf8Prefix(text: string, bytes: number): string {
  const buffer = Buffer.from(text);
  if (buffer.length <= bytes) return text;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (let end = bytes; end >= Math.max(0, bytes - 3); end--) {
    try { return decoder.decode(buffer.subarray(0, end)); } catch { /* Cut only at a UTF-8 boundary. */ }
  }
  return "";
}

export async function readSessionWindow(
  file: string, options: { offset: number; limit: number; column?: number; signal?: AbortSignal },
): Promise<{ text: string; startLine: number; endLine: number; truncated: boolean; next?: { line: number; column: number } }> {
  options.signal?.throwIfAborted();
  const stream = createReadStream(file, { encoding: "utf8", signal: options.signal });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  const page: string[] = [];
  let lineNumber = 0;
  let bytes = 0;
  let truncated = false;
  let next: { line: number; column: number } | undefined;
  try {
    for await (const line of lines) {
      options.signal?.throwIfAborted();
      lineNumber++;
      if (lineNumber < options.offset) continue;
      const available = MAX_PAGE_BYTES - bytes - (page.length ? 1 : 0);
      if (available <= 0) { truncated = true; next = { line: lineNumber, column: 0 }; break; }
      let column = lineNumber === options.offset ? options.column ?? 0 : 0;
      // Do not split a surrogate pair when a caller chooses a character position.
      if (column > 0 && column < line.length && /[\uDC00-\uDFFF]/.test(line[column]) && /[\uD800-\uDBFF]/.test(line[column - 1])) column--;
      const remainder = line.slice(column);
      const text = utf8Prefix(remainder, available);
      page.push(text);
      bytes += Buffer.byteLength(text) + (page.length > 1 ? 1 : 0);
      if (text.length !== remainder.length) { truncated = true; next = { line: lineNumber, column: column + text.length }; break; }
      if (page.length === options.limit) break;
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  return { text: page.join("\n"), startLine: options.offset, endLine: options.offset + page.length - 1, truncated, ...(next ? { next } : {}) };
}
