import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { connectAgentDocumentation } from "pi-agent-ide/api/documentation";
import { connectReadPlugin, READ_API_VERSION, READ_PROTOCOL } from "pi-agent-ide/api/read";
import { ResourceError } from "pi-agent-ide/api/resource";
import { connectSearchPlugin, SEARCH_API_VERSION, SEARCH_PROTOCOL, selectionData } from "pi-agent-ide/api/search";
import { searchSessionFile, type SessionMatch } from "./session-search.ts";
import { readSessionWindow } from "./session-read.ts";

const GUIDE = `# Session history

Read or search \`session:live\` for the current session and \`session:archive\` for entries removed by compaction.

Each line is one JSONL entry, including tool calls and results. Read with a positive line offset and limit; the default is 50 lines for session:live and session:archive, or one line for a search hit or Next address. An explicit offset overrides the address line and column. A page is capped at 64 KiB; read its Next address to continue, including within a long line. Search matches literal text within one line, ignoring case by default; caseSensitive and wholeWord are supported. Read the address shown with a match to see its surrounding text. Addresses use zero-based UTF-16 columns. For more search results, repeat the same query and options with the returned More address as path. These windows are not editable selections.

Session resources are read-only. SESSION_EDIT_READ_ONLY, SESSION_DELETE_READ_ONLY, SESSION_MOVE_READ_ONLY and SESSION_COPY_READ_ONLY mean no change was made. SESSION_NO_FILE means this session has no file. SESSION_ARCHIVE_NOT_FOUND means it has no archive. SESSION_INVALID_ADDRESS means the address is not supported. SESSION_SEARCH_UNSUPPORTED means an unsupported search option or query was supplied; use a literal single-line query without include or exclude. SESSION_SEARCH_FAILED means the file could not be searched.
`;

interface SearchPayload { matches: SessionMatch[]; next?: string; source: string }
const own = (source: unknown): source is string => typeof source === "string" && source.startsWith("session:");
const matchAddress = (match: SessionMatch) => `${match.source}?line=${match.lineNumber}&column=${Math.max(0, match.startColumn - 100)}`;

export function registerSessionResources(pi: ExtensionAPI) {
  let currentFile: (() => string | undefined) | undefined;
  pi.on("session_start", (_event, ctx) => { currentFile = () => ctx.sessionManager.getSessionFile(); });

  connectAgentDocumentation(pi, [{ id: "session", description: "Read and search this session and its archive.", markdown: GUIDE,
    triggers: ["read", "search"].map((tool) => ({ tool, resourcePrefixes: ["session:"] })) }]);

  void connectReadPlugin(pi, {
    protocol: READ_PROTOCOL, apiVersion: READ_API_VERSION, id: "session-guide",
    setup(api) {
      api.addResolver({ priority: -200, resolver: { id: "session-guide", async tryResolve(source) {
        return source === "session:guide"
          ? { kind: "resolved", resource: { source, read: async () => [{ type: "text", text: GUIDE }] } }
          : { kind: "not-handled" };
      } } });
      api.addHandler({ stage: "pre-read", async handler(context) {
        const source = context.request.path;
        if (!own(source) || source === "session:guide") return { kind: "continue", context };
        const fail = (code: string) => ({ kind: "return" as const, result: {
          content: [{ type: "text" as const, text: `${code}: ${source}. Read session:guide for supported addresses and options.` }],
          details: { source, resolvedBy: "session" }, isError: true,
        } });
        const address = /^session:(live|archive)(?:\?line=([1-9]\d*)&column=(0|[1-9]\d*))?$/.exec(source);
        if (!address || (address[2] && (!Number.isSafeInteger(Number(address[2])) || !Number.isSafeInteger(Number(address[3]))))) return fail("SESSION_INVALID_ADDRESS");
        const { offset = address[2] ? Number(address[2]) : 1, limit = address[2] && context.request.offset === undefined ? 1 : 50, views = [] } = context.request;
        const column = context.request.offset === undefined && address[3] ? Number(address[3]) : 0;
        if (!Number.isSafeInteger(offset) || offset < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000 || views.length) return fail("SESSION_INVALID_RANGE");
        const file = currentFile?.();
        if (!file || !file.endsWith(".jsonl")) return fail("SESSION_NO_FILE");
        try {
          const page = await readSessionWindow(address[1] === "live" ? file : file.replace(/\.jsonl$/, ".archive.jsonl"), { offset, limit, column, signal: context.resolverContext.signal });
          const next = page.next && `session:${address[1]}?line=${page.next.line}&column=${page.next.column}`;
          const label = page.endLine < page.startLine ? `No lines at or after ${page.startLine}.` : `Lines ${page.startLine}–${page.endLine}:`;
          const text = `${label}${page.text ? `\n${page.text}` : ""}${next ? `\nNext: ${next}` : ""}`;
          return { kind: "return", result: { content: [{ type: "text", text }],
            script: { kind: "native", source, blocks: [{ type: "text", text }] },
            details: { source, resolvedBy: "session", startLine: page.startLine, endLine: page.endLine, ...(next ? { next } : {}) } } };
        } catch (error) {
          if (error instanceof Error && error.name === "AbortError") throw error;
          return fail((error as NodeJS.ErrnoException).code === "ENOENT" && address[1] === "archive" ? "SESSION_ARCHIVE_NOT_FOUND" : "SESSION_READ_FAILED");
        }
      } });
      api.describe({ offset: "For session:live and session:archive, use a positive line number; read session:guide for details." });
    },
  });

  void connectSearchPlugin(pi, {
    protocol: SEARCH_PROTOCOL, apiVersion: SEARCH_API_VERSION, id: "session",
    setup(api) {
      api.addResolver({ priority: -200, resolver: {
        id: "session",
        readResources: (request) => own(request.path) ? [request.path] : [],
        async tryResolve(request, context) {
          if (!own(request.path)) return { kind: "not-handled" };
          const source = request.path;
          const match = /^session:(live|archive)(?:\?from=([1-9]\d*))?$/.exec(source);
          if (!match || (match[2] !== undefined && !Number.isSafeInteger(Number(match[2])))) return { kind: "failed", error: new ResourceError("SESSION_INVALID_ADDRESS", source, "not-applied") };
          if (request.multiline || request.include || request.exclude || request.query.length > 4096 || /[\r\n]/.test(request.query) || request.query.startsWith("regex:") || /\s(?:AND|OR|NOT|\|)\s|\|\|/.test(request.query)) {
            return { kind: "failed", error: new ResourceError("SESSION_SEARCH_UNSUPPORTED", source, "not-applied") };
          }
          const file = currentFile?.();
          if (!file || !file.endsWith(".jsonl")) return { kind: "failed", error: new ResourceError("SESSION_NO_FILE", source, "not-applied") };
          const target = match[1] === "live" ? file : file.replace(/\.jsonl$/, ".archive.jsonl");
          const canonical = `session:${match[1]}`;
          try {
            const result = await searchSessionFile(target, canonical, request.query, {
              from: match[2] ? Number(match[2]) : 1, limit: Math.min(request.limit ?? 50, 200),
              caseSensitive: request.caseSensitive, wholeWord: request.wholeWord, signal: context.signal,
            });
            return { kind: "resolved", payload: { source: canonical, matches: result.matches,
              next: result.nextLine ? `${canonical}?from=${result.nextLine}` : undefined } satisfies SearchPayload };
          } catch (error) {
            if (error instanceof Error && error.name === "AbortError") throw error;
            const code = (error as NodeJS.ErrnoException).code === "ENOENT" && match[1] === "archive" ? "SESSION_ARCHIVE_NOT_FOUND" : "SESSION_SEARCH_FAILED";
            return { kind: "failed", error: new ResourceError(code, source, "not-applied") };
          }
        },
        toScriptData(payload) {
          const result = payload as SearchPayload;
          return { ...selectionData(result.matches, !result.next, undefined, { matchTargets: result.matches.map(matchAddress) }), ...(result.next ? { notices: [`More: ${result.next}`] } : {}) };
        },
        format(payload) {
          const result = payload as SearchPayload;
          const lines = result.matches.map((m) => `${m.source}:${m.lineNumber}: ${m.preview}\nRead: ${matchAddress(m)}`);
          if (result.next) lines.push(`More: ${result.next}`);
          return { content: [{ type: "text", text: lines.join("\n") || "No matches." }], details: { source: result.source } };
        },
      } });
      api.describe("Search session:live or session:archive for literal text in this session or its archive; read session:guide for details.");
    },
  });
}
