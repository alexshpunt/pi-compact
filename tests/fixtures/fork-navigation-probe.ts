import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** A deterministic provider and the same navigation API used by Pi's /tree command. */
export default function forkNavigationProbe(pi: ExtensionAPI): void {
  pi.registerProvider("fork-probe", {
    name: "Fork probe",
    baseUrl: "http://unused.invalid",
    apiKey: "unused",
    api: "openai-completions",
    models: [{
      id: "fork-probe", name: "Fork probe", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000, maxTokens: 4096,
    }],
    streamSimple(model) {
      const stream = createAssistantMessageEventStream();
      const text = "Deterministic response for the active branch.";
      const message = {
        role: "assistant" as const, content: [{ type: "text" as const, text: "" }],
        api: model.api, provider: model.provider, model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop" as const, timestamp: Date.now(),
      };
      queueMicrotask(() => {
        stream.push({ type: "start", partial: message });
        stream.push({ type: "text_start", contentIndex: 0, partial: message });
        message.content[0].text = text;
        stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
        stream.push({ type: "text_end", contentIndex: 0, content: text, partial: message });
        stream.push({ type: "done", reason: "stop", message });
        stream.end();
      });
      return stream;
    },
  });

  pi.registerCommand("rewind-fork-probe", {
    description: "Navigate to the first user message",
    handler: async (_args, ctx) => {
      const first = ctx.sessionManager.getBranch().find((entry) =>
        entry.type === "message" && entry.message.role === "user",
      );
      if (!first) throw new Error("First user message was not found");
      const result = await ctx.navigateTree(first.id, { summarize: false });
      if (result.cancelled) throw new Error("Tree navigation was cancelled");
    },
  });
}
