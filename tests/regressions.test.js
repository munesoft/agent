"use strict";
// Behaviour fixed or added in 4.0.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { z } = require("zod");
const agentlib = require("../index");
const { mockServer } = require("./helpers/mock-server");

const {
  createAgent, createBridge, createLLM, redact, defineTool, ToolRegistry, ToolInputValidationError, UnknownIntentError,
  MCPDiscovery, MCPToolError, EventBus, Orchestrator, ModelRouter, FileCoordinator, safeParallel, validateJsonSchema, streamAgent,
} = agentlib;

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const agentWith = (handler, config = {}, options) => createAgent({
  tools: [{ name: "act", description: "act", handler, options }],
  rules: [{ pattern: /.+/, action: "act", confidence: 1 }], ...config,
});

// ── Module shape ──────────────────────────────────────────────────────────────

test("every export is available to ESM named imports", async () => {
  for (const file of ["../index.js", "../packages/integrations/index.js"]) {
    const esm = Object.keys(await import(file)).filter(name => !["default", "module.exports"].includes(name)).sort();
    assert.deepEqual(esm, Object.keys(require(file)).sort());
  }
});

test("no export is undefined", () => {
  for (const [name, value] of Object.entries(agentlib)) assert.notEqual(value, undefined, name);
});

// ── Agent ─────────────────────────────────────────────────────────────────────

test("agent-level execution options apply to its tools", async () => {
  let calls = 0;
  const flaky = agentWith(() => { if (++calls < 3) throw new Error("flaky"); return "ok"; }, { execution: { retries: 2, retryDelay: 1 } });
  assert.equal((await flaky.run("go")).output, "ok");
  const slow = await agentWith(() => wait(500), { execution: { timeout: 20 } }).run("go");
  assert.match(slow.error.message, /Timeout after 20ms/);
});

test("a tool's own options win over the agent's, and all of them are kept", async () => {
  let calls = 0;
  const agent = agentWith(() => { calls++; throw new Error("no"); }, { execution: { retries: 5, retryDelay: 1 } }, { retries: 0, breakerThreshold: 1 });
  await agent.run("go");
  assert.equal(calls, 1);
  assert.match((await agent.run("go")).error.message, /Circuit open/);
});

test("concurrent runs get distinct session ids", async () => {
  const agent = agentWith(() => "ok");
  const ids = (await Promise.all([...Array(20)].map(() => agent.run("go")))).map(r => r.sessionId);
  assert.equal(new Set(ids).size, 20);
});

test("run() and stream() share one pipeline: events, onError and callbacks", async () => {
  const agent = agentWith(() => "ok");
  const stages = [], events = [];
  agent.events.on("*", e => events.push(e.event));
  await agent.stream("go", stage => stages.push(stage));
  assert.deepEqual(stages, ["start", "sanitized", "intent", "routing", "executed", "done"]);
  assert.deepEqual(events, ["agent.run", "intent.parsed", "tool.selected", "tool.executed", "memory.updated"]);
  const failing = createAgent().onError(() => "handled");
  assert.equal(await failing.stream("nothing matches"), "handled");
});

test("streamEvents() yields only its own run on a shared bus", async () => {
  const events = new EventBus();
  const make = name => agentWith(async () => { await wait(10); return name; }, { events });
  const collect = async agent => { const ids = new Set(); let output; for await (const item of agent.streamEvents("go")) { if (item.type === "event") ids.add(item.data.sessionId); else output = item.response.output; } return [ids.size, output]; };
  assert.deepEqual(await Promise.all([collect(make("a")), collect(make("b"))]), [[1, "a"], [1, "b"]]);
});

test("leaving streamEvents() early aborts the run", async () => {
  let aborted = false;
  const agent = agentWith((_args, { signal }) => new Promise(resolve => signal.addEventListener("abort", () => { aborted = true; resolve(); })));
  for await (const item of streamAgent(agent, "go")) if (item.event === "tool.selected") { await wait(10); break; }
  await wait(10);
  assert.ok(aborted);
});

test("an unknown intent says why the model could not help", async () => {
  const down = { complete: async () => { throw new Error("bad key"); }, functionCall: async () => { throw new Error("bad key"); } };
  const { error } = await createAgent({ llmProvider: down }).run("hello");
  assert.ok(error instanceof UnknownIntentError);
  assert.match(error.message, /bad key/);
});

test("rules still apply when the model answers 'unknown'", async () => {
  const shrug = { complete: async () => '```json\n{"action":"unknown"}\n```' };
  assert.equal((await agentWith(() => "ok", { llmProvider: shrug }).run("go")).output, "ok");
});

test("the run's AbortSignal reaches the model", async () => {
  const controller = new AbortController();
  let seen;
  const llm = { functionCall: async ({ signal }) => { seen = signal; controller.abort(); throw new Error("aborted"); }, complete: async () => assert.fail("must not be called") };
  const result = await agentWith(() => "ok", { llmProvider: llm }).run("go", { signal: controller.signal });
  assert.equal(seen, controller.signal);
  assert.equal(result.success, false);
});

test("an agent drives a real adapter end to end", async () => {
  const server = await mockServer({ stop_reason: "tool_use", content: [{ type: "tool_use", name: "greet", input: { name: "Ann" } }] });
  try {
    const agent = createAgent({
      llmProvider: createLLM("claude", { apiKey: "k", baseURL: server.url }),
      tools: [defineTool({ name: "greet", description: "Greet", schema: z.object({ name: z.string(), punctuation: z.string().default("!") }), handler: ({ name, punctuation }) => `Hi ${name}${punctuation}` })],
    });
    assert.equal((await agent.run("say hi to Ann")).output, "Hi Ann!");
    assert.deepEqual(server.requests[0].body.tools[0].input_schema.required, ["name"]);
  } finally { await server.close(); }
});

// ── Redaction ─────────────────────────────────────────────────────────────────

test("redact() masks current key formats", () => {
  const filler = "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
  const keys = [`sk-proj-${filler}_x-y`, `sk-ant-api03-${filler}`, `ghp_${filler}`, `github_pat_${filler}`, `npm_${filler}`, `hf_${filler}`, `gsk_${filler}`, `xai-${filler}`, "AKIAIOSFODNN7EXAMPLE", `AIza${filler.slice(0, 35)}`];
  for (const key of keys) assert.ok(!redact(`key ${key} end`).includes(key.slice(-8)), key.slice(0, 10));
  assert.equal(redact("-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----"), "[REDACTED_PRIVATE_KEY]");
});

test("redact() masks card numbers but not timestamps or order numbers", () => {
  assert.equal(redact("pay 4111 1111 1111 1111 now"), "pay [REDACTED_CARD] now");
  assert.equal(redact("amex 378282246310005"), "amex [REDACTED_CARD]");
  for (const text of ["at 1767225600000 ok", "order 1234567890123456 ok", "a task-with-a-long-kebab-case-name"]) assert.equal(redact(text), text);
});

// ── Schemas ───────────────────────────────────────────────────────────────────

test("defineTool accepts Zod, keeps nested fields for the model and validates", async () => {
  const tool = defineTool({ name: "t", description: "t", schema: z.object({ tags: z.array(z.string()), at: z.object({ city: z.string() }) }), handler: input => input });
  assert.deepEqual(tool.inputSchema.properties.at.required, ["city"]);
  assert.deepEqual(await tool.handler({ tags: ["a"], at: { city: "Nairobi" } }), { tags: ["a"], at: { city: "Nairobi" } });
  await assert.rejects(tool.handler({ tags: [1], at: { city: "x" } }), error => error instanceof ToolInputValidationError && /tags\.0/.test(error.message));
});

test("defineTool accepts any Standard Schema validator", async () => {
  const schema = { "~standard": { version: 1, vendor: "x", validate: v => (v.n > 0 ? { value: { n: v.n * 2 } } : { issues: [{ message: "too small", path: [{ key: "n" }] }] }), jsonSchema: { input: () => ({ type: "object", properties: { n: { type: "number" } } }) } } };
  const tool = defineTool({ name: "t", description: "t", schema, handler: input => input });
  assert.deepEqual(await tool.handler({ n: 2 }), { n: 4 });
  await assert.rejects(tool.handler({ n: 0 }), /n: too small/);
});

test("validateJsonSchema supports lists of types", () => {
  const schema = { type: "object", properties: { note: { type: ["string", "null"] } } };
  assert.ok(validateJsonSchema(schema, { note: null }).valid);
  assert.ok(!validateJsonSchema(schema, { note: 1 }).valid);
});

test("integer arrays pass router validation", async () => {
  const agent = createAgent({ tools: [{ name: "sum", description: "sum", schema: { n: { type: "array", items: "integer" } }, handler: ({ n }) => n.length }], rules: [{ pattern: /.+/, action: "sum", extract: () => ({ n: [1, 2] }), confidence: 1 }] });
  assert.equal((await agent.run("go")).output, 2);
});

// ── MCP ───────────────────────────────────────────────────────────────────────

const mcpClient = (results, pages = [{ tools: [{ name: "t", description: "t", inputSchema: { type: "object", properties: { at: { type: "object", properties: { city: { type: "string" } } } } } }] }]) => ({
  listTools: async params => pages[Number(params?.cursor || 0)],
  callTool: async () => results,
});

for (const [name, load] of [["MCPDiscovery", (client, registry) => new MCPDiscovery({ prefix: false }).add("s", client).discover(registry)], ["MCPBridge", (client, registry) => createBridge("mcp").importFromServer(client, registry)]]) {
  test(`${name}: text, structured and error results`, async () => {
    const call = async results => { const registry = new ToolRegistry(); await load(mcpClient(results), registry); return registry.get("t").handler({}); };
    assert.equal(await call({ content: [{ type: "text", text: "plain words" }] }), "plain words");
    assert.deepEqual(await call({ content: [{ type: "text", text: "x" }], structuredContent: { a: 1 } }), { a: 1 });
    await assert.rejects(call({ isError: true, content: [{ type: "text", text: "boom" }] }), error => error instanceof MCPToolError && error.message === "boom");
  });
  test(`${name}: follows pagination and keeps nested schemas`, async () => {
    const registry = new ToolRegistry();
    const first = mcpClient().listTools;
    await load({ listTools: async p => (p ? { tools: [{ name: "t2" }] } : { ...(await first()), nextCursor: "1" }), callTool: async () => ({}) }, registry);
    assert.deepEqual(registry.list().map(t => t.name), ["t", "t2"]);
    assert.deepEqual(createBridge("mcp").toMCPTools(registry).tools[0].inputSchema.properties.at.properties, { city: { type: "string" } });
  });
}

// ── Bridges ───────────────────────────────────────────────────────────────────

test("webhook bridges keep port, path and query, and report HTTP errors", async () => {
  const server = await mockServer({ done: true }, { body: "Accepted" }, { status: 500, body: "nope" });
  try {
    const n8n = createBridge("n8n").webhookTool("w", "w", `${server.url}/hook/1?token=abc`);
    assert.deepEqual(await n8n.handler({ data: { a: 1 } }), { done: true });
    assert.equal(server.requests[0].url, "/hook/1?token=abc");
    assert.deepEqual(server.requests[0].body, { a: 1 });
    assert.deepEqual(await createBridge("make").webhookTool("m", "m", server.url).handler({}), { triggered: true, result: { raw: "Accepted" } });
    await assert.rejects(createBridge("flowise", { apiUrl: server.url + "/" }).chatflowTool("f", "f", "id").handler({ question: "q" }), /HTTP 500/);
    assert.equal(server.requests.length, 3, "webhooks are not retried");
  } finally { await server.close(); }
});

test("bridges export real JSON Schema for shorthand fields", () => {
  const registry = new ToolRegistry().register({ name: "t", description: "t", schema: { a: "string", b: "number?" }, handler: () => 1 });
  const expected = { type: "object", properties: { a: { description: "a", type: "string" }, b: { description: "b", type: "number" } }, required: ["a"] };
  assert.deepEqual(createBridge("langchain").toTools(registry)[0].schema, expected);
  assert.deepEqual(createBridge("openai-agents").toTools(registry)[0].parameters, expected);
  assert.equal(createBridge("semantic-kernel").toKernelFunctions(registry)[0].parameters[1].isRequired, false);
});

// ── Coordination and routing ──────────────────────────────────────────────────

test("Orchestrator.parallel never overlaps tasks on the same file", async () => {
  const run = async onConflict => {
    let active = 0, peak = 0;
    const agent = agentWith(async () => { peak = Math.max(peak, ++active); await wait(10); active--; return "ok"; });
    const result = await new Orchestrator({ onConflict }).register("ed", agent).parallel([{ agent: "ed", input: "1", files: ["a.js"] }, { agent: "ed", input: "2", files: ["./A.js"] }]);
    return [peak, result.outputs.map(o => o.success)];
  };
  assert.deepEqual(await run("reject"), [1, [true, false]]);
  assert.deepEqual(await run("serialize"), [1, [true, true]]);
});

test("safeParallel keeps task order, and calls sharing a coordinator do not collide", async () => {
  const orch = new Orchestrator().register("ed", agentWith(async () => { await wait(15); return "ok"; }));
  const tasks = [{ agent: "ed", input: "1", files: ["a"] }, { agent: "ed", input: "2", files: ["a"] }, { agent: "ed", input: "3", files: ["b"] }];
  const { raw } = await safeParallel(orch, tasks, { onConflict: "serialize" });
  assert.deepEqual(raw.map(r => r.input), ["1", "2", "3"]);
  const coordinator = new FileCoordinator();
  const both = await Promise.all([1, 2].map(() => safeParallel(orch, [tasks[0]], { coordinator })));
  assert.deepEqual(both.map(r => r.success).sort(), [false, true]);
});

test("a failed handoff is a failure", async () => {
  const orch = new Orchestrator()
    .register("a", createAgent({ rules: [{ pattern: /.+/, action: "handoff_to_b", extract: () => ({ task: "x" }), confidence: 1 }] }))
    .register("b", agentWith(() => { throw new Error("b broke"); })).enableHandoff("a", ["b"]);
  const result = await orch.run("a", "go");
  assert.equal(result.success, false);
  assert.match(result.error.message, /b broke/);
});

test("ModelRouter streams from the next route when the first fails before any text", async () => {
  const router = new ModelRouter({ routes: [
    { name: "down", priority: 1, adapter: { async *stream() { throw new Error("down"); } } },
    { name: "up", adapter: { async *stream() { yield "a"; yield "b"; } } },
  ] });
  const chunks = []; for await (const chunk of router.stream({ user: "x" })) chunks.push(chunk);
  assert.deepEqual(chunks, ["a", "b"]);
});

test("EventBus maxHistory 0 keeps nothing", () => {
  const bus = new EventBus({ maxHistory: 0 });
  bus.emit("x");
  assert.equal(bus.history().length, 0);
});
