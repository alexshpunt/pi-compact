import { describe, expect, it } from "vitest";
import { registerSessionRefusals } from "../src/session-refusals.ts";
import type { TextEditorPlugin, FileOperationResolver } from "pi-agent-ide/api/text-editor";
import type { ResourceResolver } from "pi-agent-ide/api/resource";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

function installed() {
  let plugin: TextEditorPlugin | undefined;
  const pi = {
    events: {
      on: () => () => {},
      emit: (_event: string, request: { plugin: TextEditorPlugin }) => { plugin = request.plugin; },
    },
    on: () => {},
  } as unknown as ExtensionAPI;
  registerSessionRefusals(pi);
  if (!plugin) throw new Error("Plugin was not registered");
  let resolver: ResourceResolver | undefined;
  let fileOperation: FileOperationResolver | undefined;
  plugin.setup({
    addResolver: (registration: { resolver: ResourceResolver }) => { resolver = registration.resolver; },
    addFileOperationResolver: (handler: FileOperationResolver) => { fileOperation = handler; },
    tool: () => ({ addSemanticHandler: () => {} }),
  } as never);
  if (!resolver || !fileOperation) throw new Error("Refusal handlers were not installed");
  return { resolver, fileOperation };
}

describe("session read-only protection", () => {
  it("refuses editor resource resolution for any session address", async () => {
    const { resolver } = installed();
    for (const source of ["session:", "session:archive", "session:missing"]) {
      const result = await resolver.tryResolve(source, { cwd: "/tmp" });
      expect(result.kind).toBe("resolved");
      if (result.kind !== "resolved") throw new Error("expected resource");
      await expect(result.resource.write?.([{ type: "text", text: "changed" }], { cwd: "/tmp" })).rejects.toMatchObject({ code: "SESSION_EDIT_READ_ONLY", source, effect: "not-applied" });
    }
    expect(await resolver.tryResolve("notes.txt", { cwd: "/tmp" })).toEqual({ kind: "not-handled" });
  });

  it.each(["delete", "copy", "move"] as const)("refuses %s on owned endpoints", async (operation) => {
    const { fileOperation } = installed();
    const inputs = operation === "delete" ? [{ path: "session:archive" }] : [
      { path: "session:archive", target: "local.txt" },
      { path: "local.txt", target: "session:archive" },
      { path: "session:archive", target: "session:live" },
    ];
    for (const input of inputs) {
      expect(await fileOperation(operation, input, { cwd: "/tmp" })).toMatchObject({
        kind: "file-operation", operation, ok: false, effect: "not-applied",
        error: { code: `SESSION_${operation.toUpperCase()}_READ_ONLY` },
      });
    }
    expect(await fileOperation(operation, { path: "other", target: "other2" }, { cwd: "/tmp" })).toBeUndefined();
  });
});
