import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { PiIntegrationTest } from "pi-coding-agent-test";

const artifacts = fileURLToPath(new URL("../.tmp/test-runs", import.meta.url));
const modelContextWindow = 128000;

async function startProvider() {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    let request = null;
    try { request = JSON.parse(body); } catch {}
    if (!request || !req.url?.endsWith("/chat/completions")) {
      res.writeHead(404);
      res.end();
      return;
    }
    const fields = {};
    for (const key of ["max_tokens", "max_completion_tokens", "max_output_tokens"]) {
      if (Object.hasOwn(request, key)) fields[key] = request[key];
    }
    requests.push({
      url: req.url,
      fields,
      messageCount: request.messages?.length ?? 0,
      approxChars: JSON.stringify(request.messages ?? "").length,
    });
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const id = `chatcmpl-${requests.length}`;
    const base = { id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: request.model };
    const send = (choices, usage) => res.write(`data: ${JSON.stringify({ ...base, choices, ...(usage ? { usage } : {}) })}\n\n`);
    send([{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }]);
    send([{ index: 0, delta: { content: "ok" }, finish_reason: null }]);
    send([{ index: 0, delta: {}, finish_reason: "stop" }], { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 });
    res.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    port,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function runScenario(t, { name, prompt }) {
  const provider = await startProvider();
  t.after(() => provider.close());
  const cwd = await mkdtemp(join(tmpdir(), "pi-no-completion-room-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const agentDir = join(cwd, "agent");
  await mkdir(join(agentDir, "extensions"), { recursive: true });
  await mkdir(join(cwd, ".pi"), { recursive: true });
  const compactSettings = { compaction: { enabled: true } };
  await writeFile(join(cwd, ".pi", "settings.json"), JSON.stringify(compactSettings));
  await writeFile(join(agentDir, "settings.json"), JSON.stringify(compactSettings));
  await writeFile(join(agentDir, "models.json"), JSON.stringify({
    providers: {
      fixture: {
        baseUrl: `http://127.0.0.1:${provider.port}/v1`,
        api: "openai-completions",
        apiKey: "fixture-key",
        models: [{
          id: "documented-context",
          name: "Documented context fixture",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: modelContextWindow,
          maxTokens: 4096,
        }],
      },
    },
  }));
  await writeFile(join(agentDir, "auth.json"), JSON.stringify({}));
  const run = new PiIntegrationTest({
    testName: name,
    cwd,
    artifactsDir: artifacts,
    transport: "rpc",
    providerMode: "user",
    model: "fixture/documented-context",
    extensions: [],
    tools: [],
    piCommand: process.env.PI_COMPACT_TEST_PI ?? "pi",
    isolateUserResources: false,
    environment: { PI_CODING_AGENT_DIR: agentDir },
    timeoutMs: 20000,
  });
  const result = await run.run(prompt);
  return { provider, result };
}

test("unmodified Pi sends a one-token request when there is no completion room", async (t) => {
  const { provider, result } = await runScenario(t, {
    name: "no-completion-room-unmodified",
    prompt: "x".repeat(600000),
  });
  assert.ok(result);
  assert.equal(provider.requests.length, 1, "the unmodified path calls the provider once");
  assert.equal(provider.requests[0].fields.max_completion_tokens, 1, "Pi clamps max_tokens to 1");
});

test("unmodified Pi keeps a positive completion budget for an ordinary request", async (t) => {
  const { provider, result } = await runScenario(t, {
    name: "no-completion-room-ordinary",
    prompt: "Say ok.",
  });
  assert.equal(provider.requests.length, 1);
  assert.ok(provider.requests[0].fields.max_completion_tokens > 1, "ordinary request keeps a positive max_tokens");
});
