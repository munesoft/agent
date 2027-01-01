"use strict";
// Every provider adapter against a local mock server: request shape, tool calls, streaming, errors.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const agentlib = require("../index");
const { mockServer, sse } = require("./helpers/mock-server");

const { createLLM, LLMError } = agentlib;
const tools = [{ name: "send", description: "Send money", schema: { to: "string", amount: "number?", currency: { type: "string", enum: ["USD", "KES"] } } }];
const parameters = {
  type: "object",
  properties: {
    to: { description: "to", type: "string" },
    amount: { description: "amount", type: "number" },
    currency: { description: "currency", type: "string", enum: ["USD", "KES"] },
  },
  required: ["to", "currency"],
};
const schema = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false };

async function withServer(replies, fn) {
  const server = await mockServer(...replies);
  try { return await fn(server); } finally { await server.close(); }
}
async function collect(iterable) { let text = ""; for await (const chunk of iterable) text += chunk; return text; }

const chatText  = { choices: [{ message: { content: "hello" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2 } };
const chatCall  = { choices: [{ message: { content: null, tool_calls: [{ function: { name: "send", arguments: '{"to":"Ann"}' } }] }, finish_reason: "tool_calls" }] };
const chatParts = sse({ choices: [{ delta: { content: "hel" } }] }, { choices: [{ delta: { content: "lo" } }] }, "[DONE]");

const CHAT_PROVIDERS = {
  mistral: "/v1/chat/completions", grok: "/v1/chat/completions", deepseek: "/chat/completions",
  qwen: "/compatible-mode/v1/chat/completions", huggingface: "/v1/chat/completions", together: "/v1/chat/completions",
  groq: "/openai/v1/chat/completions", fireworks: "/inference/v1/chat/completions", openrouter: "/api/v1/chat/completions",
  ai21: "/studio/v1/chat/completions", novita: "/openai/v1/chat/completions", ernie: "/v2/chat/completions",
};

for (const [provider, path] of Object.entries(CHAT_PROVIDERS)) {
  test(`${provider}: chat completions, tools and streaming`, () =>
    withServer([chatText, chatCall, { stream: chatParts }], async server => {
      const usage = [];
      const llm = createLLM(provider, { apiKey: "k", baseURL: server.url, onUsage: u => usage.push(u) });
      assert.equal(await llm.complete({ system: "s", user: "hi" }), "hello");
      assert.deepEqual([usage[0].inputTokens, usage[0].outputTokens], [3, 2]);
      const intent = await llm.functionCall({ user: "pay Ann", tools });
      assert.equal(intent.action, "send");
      assert.deepEqual(intent.params, { to: "Ann" });
      assert.equal(await collect(llm.stream({ user: "hi" })), "hello");

      const [first, second, third] = server.requests;
      assert.equal(first.url, path);
      assert.equal(first.headers.authorization, "Bearer k");
      assert.deepEqual(first.body.messages, [{ role: "system", content: "s" }, { role: "user", content: "hi" }]);
      assert.ok(!("temperature" in first.body) && !("max_tokens" in first.body), "unset options are not sent");
      assert.deepEqual(second.body.tools, [{ type: "function", function: { name: "send", description: "Send money", parameters } }]);
      assert.equal(third.body.stream, true);
    }));
}

test("openai: Responses API by default", () =>
  withServer([
    { output: [{ type: "reasoning" }, { type: "message", content: [{ type: "output_text", text: '{"ok":true}' }] }], error: null, usage: { input_tokens: 1, output_tokens: 1 } },
    { output: [{ type: "function_call", name: "send", arguments: '{"to":"Ann"}' }] },
    { stream: sse({ type: "response.output_text.delta", delta: "hel" }, { type: "response.output_text.delta", delta: "lo" }, { type: "response.completed", response: {} }) },
  ], async server => {
    const llm = createLLM("openai", { apiKey: "k", baseURL: server.url, api: "responses", effort: "low", maxTokens: 50 });
    assert.equal(await llm.complete({ user: "hi", schema }), '{"ok":true}');
    assert.equal((await llm.functionCall({ user: "pay", tools })).action, "send");
    assert.equal(await collect(llm.stream({ user: "hi" })), "hello");
    const [first, second] = server.requests;
    assert.equal(first.url, "/v1/responses");
    assert.equal(first.body.store, false);
    assert.equal(first.body.max_output_tokens, 50);
    assert.deepEqual(first.body.reasoning, { effort: "low" });
    assert.deepEqual(first.body.text.format, { type: "json_schema", name: "response", schema, strict: true });
    assert.deepEqual(second.body.tools, [{ type: "function", name: "send", description: "Send money", parameters, strict: false }]);
  }));

test("openai: JSON mode always mentions JSON, as the API requires", () =>
  withServer([{ output: [{ type: "message", content: [{ type: "output_text", text: "{}" }] }] }], async server => {
    await createLLM("openai", { apiKey: "k", baseURL: server.url, api: "responses" }).complete({ user: "hi", format: "json" });
    assert.match(JSON.stringify(server.requests[0].body.input), /JSON/);
  }));

test("openai: a custom baseURL uses Chat Completions, without repeating /v1", () =>
  withServer([chatText], async server => {
    assert.equal(createLLM("openai", { apiKey: "k" }).api, "responses");
    await createLLM("openai", { apiKey: "k", baseURL: server.url + "/v1" }).complete({ user: "hi" });
    assert.equal(server.requests[0].url, "/v1/chat/completions");
  }));

test("openai-compatible: key is optional, baseURL and model are not", () =>
  withServer([chatText], async server => {
    await createLLM("openai-compatible", { baseURL: server.url, model: "m" }).complete({ user: "hi" });
    assert.equal(server.requests[0].headers.authorization, undefined);
    assert.throws(() => createLLM("openai-compatible", { model: "m" }), /requires baseURL/);
    assert.throws(() => createLLM("openai-compatible", { baseURL: server.url }), /requires model/);
  }));

test("azure: v1 API by default, dated deployment route with apiVersion", () =>
  withServer([{ output: [{ type: "message", content: [{ type: "output_text", text: "hello" }] }] }, chatText], async server => {
    const base = { apiKey: "k", endpoint: server.url, deployment: "my-gpt" };
    await createLLM("azure", base).complete({ user: "hi" });
    await createLLM("azure", { ...base, apiVersion: "2024-10-21" }).complete({ user: "hi" });
    const [first, second] = server.requests;
    assert.equal(first.url, "/openai/v1/responses");
    assert.equal(first.body.model, "my-gpt");
    assert.equal(first.headers["api-key"], "k");
    assert.equal(first.headers.authorization, undefined);
    assert.equal(second.url, "/openai/deployments/my-gpt/chat/completions?api-version=2024-10-21");
  }));

test("perplexity: Agent API, with Sonar names mapped to an effort", () =>
  withServer([{ output: [{ type: "message", content: [{ type: "output_text", text: "hello" }] }] }], async server => {
    assert.equal(await createLLM("perplexity", { apiKey: "k", baseURL: server.url, model: "sonar" }).complete({ user: "hi" }), "hello");
    await createLLM("perplexity", { apiKey: "k", baseURL: server.url, model: "openai/gpt-6.2-sol" }).complete({ user: "hi" });
    const [first, second] = server.requests;
    assert.equal(first.url, "/v1/responses");
    assert.equal(first.body.effort, "fast");
    assert.equal(first.body.model, undefined);
    assert.equal(second.body.model, "openai/gpt-6.2-sol");
    assert.equal(second.body.effort, undefined);
  }));

test("claude: messages, tools, structured output and streaming", () =>
  withServer([
    { stop_reason: "end_turn", content: [{ type: "thinking", thinking: "" }, { type: "text", text: "hello" }], usage: { input_tokens: 4, output_tokens: 2 } },
    { stop_reason: "tool_use", content: [{ type: "text", text: "ok" }, { type: "tool_use", name: "send", input: { to: "Ann" } }] },
    { stream: sse({ type: "message_start", message: { usage: { input_tokens: 4 } } }, { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "x" } }, { type: "content_block_delta", delta: { type: "text_delta", text: "hello" } }, { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }) },
  ], async server => {
    const llm = createLLM("claude", { apiKey: "k", baseURL: server.url, effort: "high", fallbacks: "default" });
    assert.equal(await llm.complete({ system: "s", user: "hi", schema }), "hello");
    assert.deepEqual((await llm.functionCall({ user: "pay", tools })).params, { to: "Ann" });
    assert.equal(await collect(llm.stream({ user: "hi" })), "hello");
    const [first, second] = server.requests;
    assert.equal(first.url, "/v1/messages");
    assert.equal(first.headers["x-api-key"], "k");
    assert.equal(first.headers["anthropic-beta"], "server-side-fallback-2026-07-01");
    assert.equal(first.body.model, "claude-opus-5-6");
    assert.equal(first.body.temperature, undefined);
    assert.deepEqual(first.body.output_config, { effort: "high", format: { type: "json_schema", schema } });
    assert.deepEqual(second.body.tool_choice, { type: "auto" });
    assert.deepEqual(second.body.tools[0].input_schema, parameters);
  }));

test("claude: refusals and cut-off tool calls are errors, not results", () =>
  withServer([
    { stop_reason: "refusal", stop_details: { category: "cyber" }, content: [] },
    { stop_reason: "max_tokens", content: [{ type: "tool_use", name: "send", input: {} }] },
  ], async server => {
    const llm = createLLM("claude", { apiKey: "k", baseURL: server.url });
    await assert.rejects(llm.complete({ user: "x" }), error => error instanceof LLMError && error.code === "refusal");
    await assert.rejects(llm.functionCall({ user: "x", tools }), /cut off/);
  }));

test("gemini: key in a header, all parts read, streaming", () =>
  withServer([
    { candidates: [{ content: { parts: [{ text: "secret", thought: true }, { text: "hel" }, { text: "lo" }] } }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } },
    { candidates: [{ content: { parts: [{ text: "Sure." }, { functionCall: { name: "send", args: { to: "Ann" } } }] } }] },
    { stream: sse({ candidates: [{ content: { parts: [{ text: "hel" }] } }] }, { candidates: [{ content: { parts: [{ text: "lo" }] } }] }) },
  ], async server => {
    const llm = createLLM("gemini", { apiKey: "topsecret", baseURL: server.url });
    assert.equal(await llm.complete({ system: "s", user: "hi" }), "hello");
    assert.equal((await llm.functionCall({ user: "pay", tools })).action, "send");
    assert.equal(await collect(llm.stream({ user: "hi" })), "hello");
    assert.equal(server.requests[0].url, "/v1beta/models/gemini-4-neon:generateContent");
    assert.equal(server.requests[0].headers["x-goog-api-key"], "topsecret");
    assert.ok(!server.requests.some(r => r.url.includes("topsecret")));
    assert.deepEqual(server.requests[1].body.tools[0].functionDeclarations[0].parametersJsonSchema, parameters);
    assert.equal(server.requests[2].url, "/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse");
  }));

test("vertex: project path and bearer token", () =>
  withServer([{ candidates: [{ content: { parts: [{ text: "hello" }] } }] }], async server => {
    await createLLM("vertex", { projectId: "p", accessToken: "t", baseURL: server.url, model: "gemini-4-neon" }).complete({ user: "hi" });
    assert.equal(server.requests[0].url, "/v1/projects/p/locations/global/publishers/google/models/gemini-4-neon:generateContent");
    assert.equal(server.requests[0].headers.authorization, "Bearer t");
  }));

test("bedrock: Converse request and tool use", () =>
  withServer([
    { stopReason: "end_turn", output: { message: { content: [{ reasoningContent: {} }, { text: "hello" }] } } },
    { stopReason: "tool_use", output: { message: { content: [{ text: "ok" }, { toolUse: { name: "send", input: { to: "Ann" } } }] } } },
  ], async server => {
    const llm = createLLM("bedrock", { bearerToken: "b", baseURL: server.url });
    assert.equal(await llm.complete({ user: "hi" }), "hello");
    assert.equal((await llm.functionCall({ user: "pay", tools })).action, "send");
    assert.equal(server.requests[0].url, "/model/global.anthropic.claude-opus-5-6/converse");
    assert.equal(server.requests[0].headers.authorization, "Bearer b");
    assert.deepEqual(server.requests[1].body.toolConfig.tools[0].toolSpec.inputSchema.json, parameters);
  }));

test("bedrock: signature for a model ID containing ':' matches the aws4 package", async () => {
  // Example credentials from the AWS documentation; expected value produced by aws4.
  const llm = createLLM("bedrock", { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", region: "us-east-1" });
  const path = `/model/${encodeURIComponent("anthropic.claude-3-5-sonnet-20241022-v2:0")}/converse`;
  const headers = await llm._signAWS("POST", "bedrock-runtime.us-east-1.amazonaws.com", path, { messages: [{ role: "user", content: [{ text: "hé" }] }] }, new Date("2027-01-01T00:00:00Z"));
  assert.match(headers.Authorization, /Signature=c96908509891e9a18072db94d29e19ca0b93573404a2a31394d1f93dce4d490d$/);
});

test("cohere: v2 chat", () =>
  withServer([
    { message: { content: [{ type: "text", text: "hello" }] } },
    { message: { tool_calls: [{ function: { name: "send", arguments: '{"to":"Ann"}' } }] } },
  ], async server => {
    const llm = createLLM("cohere", { apiKey: "k", baseURL: server.url });
    assert.equal(await llm.complete({ user: "hi" }), "hello");
    assert.deepEqual((await llm.functionCall({ user: "pay", tools })).params, { to: "Ann" });
    assert.equal(server.requests[0].url, "/v2/chat");
  }));

test("ernie: key plus secret keeps the older OAuth route, and its errors surface", async () => {
  const llm = createLLM("ernie", { apiKey: "k", secretKey: "s" });
  const calls = [];
  llm._post = async (host, path) => { calls.push(path); return path.startsWith("/oauth") ? { access_token: "t" } : { error_code: 17, error_msg: "quota" }; };
  await assert.rejects(llm.complete({ user: "hi" }), /quota \(17\)/);
  assert.match(calls[1], /wenxinworkshop\/chat\/ernie-4\.0-8k\?access_token=t/);
});

test("ollama: OLLAMA_HOST forms, chat, tools and NDJSON streaming", () =>
  withServer([
    { message: { content: "hello" } },
    { message: { tool_calls: [{ function: { name: "send", arguments: { to: "Ann" } } }] } },
    { stream: ['{"message":{"content":"hel"}}\n{"mess', 'age":{"content":"lo"}}\n', '{"done":true}\n'] },
  ], async server => {
    const at = host => { const { host: h, port } = createLLM("ollama", { host }); return `${h}:${port}`; };
    assert.equal(at("box"), "box:11434");
    assert.equal(at("box:9999"), "box:9999");
    assert.equal(at("http://box:9999"), "box:9999");
    assert.equal(at("0.0.0.0"), "localhost:11434");
    const llm = createLLM("ollama", { baseURL: server.url });
    assert.equal(await llm.complete({ user: "hi" }), "hello");
    assert.deepEqual((await llm.functionCall({ user: "pay", tools })).params, { to: "Ann" });
    assert.equal(await collect(llm.stream({ user: "hi" })), "hello");
    assert.equal(server.requests[0].url, "/api/chat");
  }));

// ── Shared HTTP behaviour ─────────────────────────────────────────────────────

test("retries rate limits and honours Retry-After", () =>
  withServer([{ status: 429, headers: { "Retry-After": "0" }, body: { error: { message: "slow down" } } }, chatText], async server => {
    assert.equal(await createLLM("groq", { apiKey: "k", baseURL: server.url }).complete({ user: "hi" }), "hello");
    assert.equal(server.requests.length, 2);
  }));

test("does not retry a bad key, and reports status and message", () =>
  withServer([{ status: 401, body: { error: { message: "bad key" } } }], async server => {
    await assert.rejects(createLLM("groq", { apiKey: "k", baseURL: server.url }).complete({ user: "hi" }),
      error => error instanceof LLMError && error.status === 401 && !error.retryable && /bad key/.test(error.message));
    assert.equal(server.requests.length, 1);
  }));

test("times out without retrying", () =>
  withServer([{ hang: true }], async server => {
    await assert.rejects(createLLM("groq", { apiKey: "k", baseURL: server.url, requestTimeout: 60 }).complete({ user: "hi" }), /timed out after 60ms/);
    assert.equal(server.requests.length, 1);
  }));

test("the timeout limits silence in a stream, not its total length", () =>
  withServer([{ stream: [...Array(8)].flatMap(() => sse({ choices: [{ delta: { content: "x" } }] })), every: 50 }], async server => {
    assert.equal(await collect(createLLM("groq", { apiKey: "k", baseURL: server.url, requestTimeout: 200 }).stream({ user: "hi" })), "xxxxxxxx");
  }));

test("an AbortSignal cancels the request", () =>
  withServer([{ hang: true }], async server => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    await assert.rejects(createLLM("groq", { apiKey: "k", baseURL: server.url }).complete({ user: "hi", signal: controller.signal }), error => error.code === "aborted");
  }));

test("an unreachable host is a network error", async () => {
  await assert.rejects(createLLM("groq", { apiKey: "k", baseURL: "http://127.0.0.1:1", maxRetries: 0 }).complete({ user: "hi" }), error => error.code === "network" && /could not connect - .*(ECONNREFUSED|bad port)/.test(error.message));
});

test("malformed tool arguments are reported, not thrown as a SyntaxError", () =>
  withServer([{ choices: [{ message: { tool_calls: [{ function: { name: "send", arguments: "{oops" } }] } }] }], async server => {
    await assert.rejects(createLLM("groq", { apiKey: "k", baseURL: server.url }).functionCall({ user: "x", tools }), error => error.code === "invalid_arguments");
  }));
