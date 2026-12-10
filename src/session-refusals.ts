import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ResourceError } from "pi-agent-ide/api/resource";
import { connectTextEditorPlugin, TEXT_EDITOR_API_VERSION, TEXT_EDITOR_PROTOCOL } from "pi-agent-ide/api/text-editor";

const isSession = (source: unknown): source is string => typeof source === "string" && source.startsWith("session:");
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const refusal = (source: string) => new ResourceError("SESSION_EDIT_READ_ONLY", source, "not-applied");

/** Prevent editor mutations and whole-file operations on session resources. */
export function registerSessionRefusals(pi: ExtensionAPI): void | Promise<void> {
  return connectTextEditorPlugin(pi, {
    protocol: TEXT_EDITOR_PROTOCOL, apiVersion: TEXT_EDITOR_API_VERSION, id: "session-refusals",
    setup(api) {
      api.addResolver({ priority: -200, resolver: {
        id: "session-read-only",
        async tryResolve(source) {
          if (!isSession(source)) return { kind: "not-handled" };
          return { kind: "resolved", resource: { source,
            read: async () => [{ type: "text", text: "" }],
            async write() { throw refusal(source); },
          } };
        },
      } });
      for (const name of ["write", "insert", "replace", "delete", "copy", "move"] as const) {
        api.tool(name).addSemanticHandler({
          matches(value) { const input = record(value); return isSession(input.path) || isSession(input.target); },
          async execute(_context, value) {
            const input = record(value);
            const source = isSession(input.path) ? input.path : String(input.target);
            if (name === "write" || name === "insert" || name === "replace") throw refusal(source);
            throw new ResourceError(`SESSION_${name.toUpperCase()}_READ_ONLY`, source, "not-applied");
          },
        });
      }
      api.addFileOperationResolver(async (operation, input) => {
        if (!isSession(input.path) && !isSession(input.target)) return undefined;
        return {
          kind: "file-operation", operation, ok: false, effect: "not-applied", path: input.path,
          ...(input.target === undefined ? {} : { target: input.target }),
          error: { code: `SESSION_${operation.toUpperCase()}_READ_ONLY`, message: "Session history is read-only. Use read or search to inspect it." },
        };
      });
    },
  });
}
