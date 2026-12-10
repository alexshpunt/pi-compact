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
  file: string, options: { offset: number; limit: number; signal?: AbortSignal },
): Promise<{ text: string; startLine: number; endLine: number; truncated: boolean }> {
  options.signal?.throwIfAborted();
  const stream = createReadStream(file, { encoding: "utf8", signal: options.signal });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  const page: string[] = [];
  let lineNumber = 0;
  let bytes = 0;
  let truncated = false;
  try {
    for await (const line of lines) {
      options.signal?.throwIfAborted();
      lineNumber++;
      if (lineNumber < options.offset) continue;
      const available = MAX_PAGE_BYTES - bytes - (page.length ? 1 : 0);
      if (available <= 0) { truncated = true; break; }
      const text = utf8Prefix(line, available);
      page.push(text);
      bytes += Buffer.byteLength(text) + (page.length > 1 ? 1 : 0);
      if (text.length !== line.length) { truncated = true; break; }
      if (page.length === options.limit) break;
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  return { text: page.join("\n"), startLine: options.offset, endLine: options.offset + page.length - 1, truncated };
}
