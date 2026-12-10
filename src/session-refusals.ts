import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ResourceError } from "pi-agent-ide/api/resource";
import { connectTextEditorPlugin, TEXT_EDITOR_API_VERSION, TEXT_EDITOR_PROTOCOL } from "pi-agent-ide/api/text-editor";

const isSession = (source: unknown): source is string => typeof source === "string" && source.startsWith("session:");

/** Prevent editor mutations and whole-file operations on session resources. */
export function registerSessionRefusals(pi: ExtensionAPI): void | Promise<void> {
  return connectTextEditorPlugin(pi, {
    protocol: TEXT_EDITOR_PROTOCOL,
    apiVersion: TEXT_EDITOR_API_VERSION,
    id: "session-refusals",
    setup(api) {
      api.addResolver({
        priority: -200,
        resolver: {
          id: "session-read-only",
          async tryResolve(source) {
            if (!isSession(source)) return { kind: "not-handled" };
            return { kind: "failed", error: new ResourceError("SESSION_EDIT_READ_ONLY", source, "not-applied") };
          },
        },
      });
      api.addFileOperationResolver(async (operation, input) => {
        if (!isSession(input.path) && !isSession(input.target)) return undefined;
        return {
          kind: "file-operation",
          operation,
          ok: false,
          effect: "not-applied",
          path: input.path,
          ...(input.target === undefined ? {} : { target: input.target }),
          error: { code: `SESSION_${operation.toUpperCase()}_READ_ONLY`, message: "Session history is read-only. Use read or search to inspect it." },
        };
      });
    },
  });
}
