# @munesoft/agent

> **Build reliable AI agents in minutes.**
> The Express.js for AI agents — modular, typed, production-ready.

[![npm version](https://img.shields.io/npm/v/@munesoft/agent.svg)](https://www.npmjs.com/package/@munesoft/agent)
[![npm downloads](https://img.shields.io/npm/dm/@munesoft/agent.svg)](https://www.npmjs.com/package/@munesoft/agent)
[![install size](https://img.shields.io/bundlephobia/minzip/@munesoft/agent.svg)](https://bundlephobia.com/package/@munesoft/agent)
[![node](https://img.shields.io/node/v/@munesoft/agent.svg)](https://nodejs.org)
[![license](https://img.shields.io/npm/l/@munesoft/agent.svg)](./LICENSE)
![munesoft stack](https://img.shields.io/badge/munesoft%20stack-9%20integrations-8a2be2)

---

## What is Munesoft Agent Framework?

Infrastructure for **real AI agents** — not chatbot wrappers. An agent turns natural
language into a **validated tool call**, runs it, then **checks the result actually
satisfied the task** before returning. Every stage of that pipeline is pluggable:

```
sanitize → parse intent → guardrails → ROUTER BRAIN → execute → VERIFY → repair → memory → events
```

- **Router Brain** — scored multi-strategy resolution (exact · alias · tag · fuzzy · keyword) + schema validation
- **Verification + auto-repair** — check outputs for correctness and re-run with feedback until they pass
- **Session memory** — searchable episodic history so a later agent knows what earlier runs already did
- **File-safe orchestration** — multiple agents in parallel without stomping on each other's files
- **Hardened guardrails** — input sanitization, secret/PII redaction, rate limits, allow/block lists
- **21 LLM providers · 22 framework bridges** — every major model + plug into any ecosystem
- **Multi-agent orchestration & visual workflows** — pipelines, parallel, routing, handoff, node graphs
- **Munesoft-stack integrations** — opt-in adapters for retryx, asyncx, logx, envx, idx, objx, memoryx, loopx, api-normalizer
- **Zero-dependency core** — pure Node.js (>= 22). Works with `require` and `import`. Integrations are optional peer deps you install only if you use them

```js
const { createAgent, createLLM, checks } = require("@munesoft/agent");

const agent = createAgent({
  tools,
  llmProvider: createLLM("claude", { apiKey: process.env.ANTHROPIC_API_KEY }),
  verify:      { checks: [ checks.hasKeys(["invoiceId", "total"]) ] },
  maxRepairs:  2,
});

const res = await agent.run("Send invoice to John for $200");
// → { success, output, tool, decision, verification, repairs, steps, sessionId }
```

> **Upgrading from 3.x?** See [Upgrading to 4.0](#upgrading-to-40).

---

## Install

```bash
npm install @munesoft/agent
```

Requires Node.js 22 or newer. Use either module style:

```js
const { createAgent } = require("@munesoft/agent"); // CommonJS
import { createAgent } from "@munesoft/agent";      // ES modules / TypeScript
```

---

## Quickstart

### Without an LLM (rule-based, works instantly)

```js
const { createAgent } = require("@munesoft/agent");

const agent = createAgent({
  tools: [{
    name: "send_email",
    description: "Send an email to a recipient",
    schema: { to: "string", subject: "string" },
    handler: async ({ to, subject }) => ({ messageId: "msg_001", status: "sent" }),
  }],
  rules: [{
    pattern: /send\s+email\s+to\s+(\S+)\s+about\s+(.+)/i,
    action: "send_email",
    extract: (match) => ({ to: match[1], subject: match[2] }),
    confidence: 0.9,
  }],
});

const result = await agent.run("Send email to john@example.com about Q3 Report");
console.log(result.output);            // { messageId: "msg_001", status: "sent" }
console.log(result.decision.strategy); // "exact"
```

### With an LLM + native function calling

```js
const { createAgent, createLLM } = require("@munesoft/agent");

const llm   = createLLM("openai", { apiKey: process.env.OPENAI_API_KEY });
const agent = createAgent({ tools, llmProvider: llm });
const result = await agent.run("Send invoice to Sarah for $500");
```

---

## Router Brain

`route()` resolves an intent to a concrete tool by **scoring across strategies** instead
of a single exact-name lookup, then coerces + validates arguments against the tool schema.

| Order | Strategy | How it matches |
|:-:|----------|----------------|
| 1 | `exact` | intent action === tool name (score `1.00`) |
| 2 | `alias` | router-level `{ alias: tool }` map, or a tool's `aliases: []` |
| 3 | `tag` | a single tool tagged with the action |
| 4 | `fuzzy` | Dice bigram similarity of action vs tool name |
| 5 | `keyword` | action tokens overlapping the tool name + description |

A confidence floor (`threshold`, default `0.45`) rejects weak matches; a small
`ambiguityGap` flags ties, which an async `disambiguate()` (e.g. an LLM) or a
`fallbackTool` can break.

```js
const agent = createAgent({
  tools,
  routing: {
    threshold:    0.5,
    aliases:      { make_bill: "create_invoice" },
    fallbackTool: "handoff_to_human",
    disambiguate: async (intent, candidates) => candidates[0].name,
  },
});

const res = await agent.run("bill Acme for 250");
res.decision; // { strategy: "alias", tool: "create_invoice", score: 0.95, candidates: [...] }
```

Schema validation covers types, `enum`, `min`/`max`, `minLength`/`maxLength`, `pattern`,
array `items`, and `default`s — invalid args throw `SchemaValidationError`.

---

## Verification + Auto-Repair

Guardrails answer *"is this allowed?"*. The **Verifier** answers *"is this correct/complete?"*.
Wire checks into an agent with a repair budget and failed verifications re-run the tool with
the failure feedback injected at `ctx._verification` — until it passes or repairs run out.

```js
const { createAgent, checks } = require("@munesoft/agent");

const agent = createAgent({
  tools,
  verify:     { checks: [ checks.hasKeys(["invoiceId", "total"]), checks.range("total", { min: 0.01 }) ] },
  maxRepairs: 2,
});

const res = await agent.run("create an invoice for Acme of 250");
res.verification; // { passed: true, score: 1, checks: [...], feedback: "" }
res.repairs;      // 1  (failed once, repaired, then passed)
```

Built-in checks: `notEmpty`, `hasKeys`, `matches`, `type`, `range`, `jsonShape`,
`custom(fn)`, and `llmCheck(llm, criteria)` for model-graded self-critique. Or build a
standalone `Verifier`:

```js
const { Verifier, checks } = require("@munesoft/agent");
const report = await new Verifier()
  .check(checks.notEmpty())
  .check(checks.custom(o => o.total > 0 || "total must be positive"))
  .verify(output, { input, tool });
```

---

## Session Memory

Where `MemoryLayer` is a per-run KV + history cache, **`SessionStore`** is the long-lived,
*searchable* record of what agents actually did — intent, decisions, tools, files touched,
outcomes — one record per run ("episode"). Ranking is BM25 over an in-memory inverted index;
persistence is an append-only JSONL log. Zero dependencies.

```js
const { SessionStore, attachRecorder, makeRecallTool, createHistoryResearchAgent } = require("@munesoft/agent");

const store = new SessionStore({ path: ".agent-sessions/index.jsonl" });

// 1. Auto-capture every run of an agent from its event bus
const detach = attachRecorder(agent, store, { agentName: "billing" });

// 2. Give any agent a tool to search prior sessions mid-task
agent.addTool(makeRecallTool(store)); // → "search_prior_sessions"

// 3. Produce a pre-work brief of related prior sessions before editing
const researcher = createHistoryResearchAgent({ store });
const report = await researcher.research("harden payment retries", ["src/payments/client.ts"]);
console.log(report.brief); // cited snippets, files previously touched, known gotchas
```

`store.search(query, { file })` returns cited snippets with session IDs, so a later agent
can recover *where a decision came from* instead of repeating work.

To search coding-agent history already indexed by the optional [ctx](https://github.com/ctxrs/ctx)
CLI, use the compatible adapter as the recall source:

```js
const { CodingHistoryAdapter, makeRecallTool } = require("@munesoft/agent");
const ctxHistory = new CodingHistoryAdapter();
if (ctxHistory.available()) agent.addTool(makeRecallTool(ctxHistory));
```

---

## File-Safe Orchestration

Concurrent agents editing the same files is a classic footgun. When tasks declare `files`,
`Orchestrator.parallel()` and `safeParallel()` use `FileCoordinator` claims so overlapping edits
are **rejected** (default) or **serialized** (`new Orchestrator({ onConflict: "serialize" })`), and `researchThenEdit()` wires the
"research subagent runs first, then editors run file-safely" pattern end to end.

```js
const { safeParallel, researchThenEdit, createHistoryResearchAgent } = require("@munesoft/agent");

// Declare the files each task intends to touch
await safeParallel(orch, [
  { agent: "editor-a", input: "update client", files: ["src/payments/client.ts"] },
  { agent: "editor-b", input: "update backoff", files: ["src/util/backoff.ts"] },
], { onConflict: "serialize" });

// Research-then-edit: prior context is injected into each editor's ctx.priorContext
const { report, execution } = await researchThenEdit({
  orchestrator: orch,
  researcher:   createHistoryResearchAgent({ store }),
  task:         "harden payment retries",
  editors:      [{ agent: "editor-a", input: (rep) => `context: ${rep.relatedSessions.length} prior`, files: ["src/payments/client.ts"] }],
});
```

---

## Guardrails

Safety layer around every run — all opt-in via `guardrails: { ... }`:

```js
const agent = createAgent({
  tools,
  guardrails: {
    redactSecrets:      true,         // mask API keys, JWTs, bearer tokens, cards, emails in input
    blockOutputSecrets: true,         // reject outputs that leak a credential
    allowedActions:     ["create_invoice", "send_email"],
    blockedActions:     ["delete_account"],
    minConfidence:      0.3,          // reject low-confidence intents
    rateLimit:          30,           // max runs...
    rateWindowMs:       60000,        // ...per sliding window
    maxInputLength:     10000,
    outputValidators:   [(out, tool) => out.total >= 0 || "total must be non-negative"],
  },
});
```

The `redact(str)` helper is also exported for standalone use. Set `guardrails: false` to
disable entirely.

---

## Munesoft Stack Integration

The agent framework has a **zero-dependency core**, but ships first-class, **opt-in**
adapters for the rest of the [munesoft stack](https://www.npmjs.com/org/munesoft) at
`@munesoft/agent/integrations`. Each adapter **lazy-loads its package only when called**,
so importing the layer is always safe — you only install what you actually use. The stack
packages are declared as **optional peer dependencies**.

```bash
# Install only the pieces you want — or the whole stack:
npm install @munesoft/retryx @munesoft/asyncx @munesoft/logx @munesoft/envx \
            @munesoft/idx @munesoft/objx @munesoft/api-normalizer \
            @munesoft/memoryx @munesoft/loopx
```

| Adapter | Package | What it does |
|---------|---------|--------------|
| `loadAgentEnv(schema)` | `@munesoft/envx` | Validate & type env/config before an agent boots |
| `attachLogx(agent)` | `@munesoft/logx` | Pipe the agent lifecycle into structured logs |
| `retryableTool(tool)` / `withRetry(fn)` | `@munesoft/retryx` | Wrap flaky tools/API calls with backoff + Retry-After |
| `boundedParallel(orch, tasks, {concurrency})` | `@munesoft/asyncx` | Concurrency-capped fan-out for background jobs |
| `idFactory()` / `withStableIds(ctx)` | `@munesoft/idx` | Collision-resistant, stable internal IDs |
| `mergeSettings()` / `safeGet()` | `@munesoft/objx` | Deep settings merge + null-safe nested access |
| `normalizeResponse()` / `normalizingTool()` | `@munesoft/api-normalizer` | Normalize messy external API/tool responses |
| `createMemoryxStore()` | `@munesoft/memoryx` | Semantic episodic memory as a `SessionStore`-shaped recall source |
| `runAgentLoop(agent, input)` | `@munesoft/loopx` | Drive multi-step AI loops with stop conditions |

```js
const { createAgent } = require("@munesoft/agent");
const {
  loadAgentEnv, attachLogx, retryableTool, normalizingTool,
  createMemoryxStore, runAgentLoop, boundedParallel, idFactory, mergeSettings,
} = require("@munesoft/agent/integrations");

// envx — fail fast if the API key is missing
const cfg = await loadAgentEnv({ OPENAI_API_KEY: { type: "string", required: true } });

// retryx + api-normalizer — a resilient, self-normalizing tool
const quote = retryableTool(
  normalizingTool(rawQuoteTool, { customer: ["Customer"], amount: { keys: ["PriceUSD"], type: "number" } }, { coerceTypes: true }),
  { retries: 3 });

const agent = createAgent({ tools: [quote], /* … */ });

// logx — structured logs for every stage
const detach = await attachLogx(agent);

// loopx — run until the output is a normalized quote
const { final } = await runAgentLoop(agent, "price for Acme", {
  until: (res) => typeof res.output?.amount === "number",
});

// memoryx — searchable episodic memory (plugs into makeRecallTool / research agents)
const memory = createMemoryxStore({ namespace: "quotes" });
await memory.record({ task: "quote for Acme", outcome: "success" });

// asyncx — fan out with a concurrency cap
const batch = await boundedParallel(orch, tasks, { concurrency: 5 });
```

`stackStatus()` reports which stack packages are installed — handy for diagnostics:

```js
const { stackStatus } = require("@munesoft/agent/integrations");
stackStatus(); // { "@munesoft/retryx": { installed: true, use: "safe, retryable API calls", ... }, ... }
```

See [`examples/stack-agent.js`](examples/stack-agent.js) for a full end-to-end showcase.

---

## LLM Providers

Every major provider, one interface.

```js
const { createLLM } = require("@munesoft/agent");

createLLM("openai",     { apiKey: process.env.OPENAI_API_KEY });
createLLM("claude",     { apiKey: process.env.ANTHROPIC_API_KEY, effort: "high" });
createLLM("gemini",     { apiKey: process.env.GEMINI_API_KEY, model: "gemini-4-carbon" });
createLLM("ollama",     { model: "qwen3" });                                   // local
createLLM("openrouter", { apiKey: "...", model: "openai/gpt-sol-latest" });     // any model
createLLM("openai-compatible", { baseURL: "http://localhost:8000/v1", model: "my-model" }); // vLLM, LM Studio, a gateway…

// Shared API across every provider
await llm.complete({ system, user });                 // text
await llm.complete({ system, user, format: "json" }); // JSON text
await llm.complete({ system, user, schema });         // JSON text in the shape of your JSON Schema
await llm.functionCall({ system, user, tools });      // { action, params, confidence }
for await (const text of llm.stream({ system, user })) process.stdout.write(text);
```

| Option | Meaning |
|--------|---------|
| `apiKey`, `model`, `baseURL` | Keys fall back to the provider's usual environment variable |
| `effort` | Reasoning effort, in the provider's own terms (`"low"`, `"high"`, …) |
| `temperature`, `maxTokens` | Sent only if you set them; many reasoning models reject `temperature`. Claude requires a limit, so its `maxTokens` defaults to 16000 |
| `requestTimeout`, `maxRetries` | 120000 ms (300000 for Ollama) and 2. Rate limits, 5xx and network errors are retried, honouring `Retry-After` |
| `onUsage` | `({ provider, model, inputTokens, outputTokens }) => {}` after each call |
| `headers`, `extraBody` | Merged into every request, for provider features not covered here |
| `api` | OpenAI and Azure: `"responses"` (default) or `"chat"` |
| `fallbacks` | Claude: `"default"` lets Anthropic retry a safety refusal on another model |

Pass `signal` to any call to cancel it. Failures throw an `LLMError` with `status`, `code` and
`retryable`; a Claude refusal has `code: "refusal"`.

Model names change often: each provider has a sensible default, but set `model` yourself in
production. The Claude default, `claude-opus-5-6`, needs 30-day data retention; organizations with
zero data retention should use `claude-opus-5-5`. `schema` is not applied on Bedrock or the older
ERNIE key-and-secret route, and Cohere and Bedrock return `stream()` output in one piece.

| Provider | Key | Provider | Key |
|----------|-----|----------|-----|
| **OpenAI** | `openai` / `gpt` | **Hugging Face** | `huggingface` / `hf` |
| **Anthropic Claude** | `claude` / `anthropic` | **Ollama (local)** | `ollama` / `local` |
| **Google Gemini** | `gemini` / `google` | **Together AI** | `together` |
| **Google Vertex AI** | `vertex` | **Groq** | `groq` |
| **Azure OpenAI** | `azure` / `microsoft` | **Fireworks AI** | `fireworks` |
| **AWS Bedrock** | `bedrock` / `aws` | **OpenRouter** | `openrouter` |
| **Mistral AI** | `mistral` | **AI21 Labs** | `ai21` / `jamba` |
| **Cohere** | `cohere` | **NovitaAI** | `novita` |
| **xAI Grok** | `grok` / `xai` | **DeepSeek** | `deepseek` |
| **Perplexity AI** | `perplexity` | **Alibaba Qwen** | `qwen` / `alibaba` |
| **Baidu ERNIE** | `ernie` / `baidu` | | |

```js
const { listProviders } = require("@munesoft/agent");
listProviders(); // every supported provider + alias
```

---

## Framework Bridges

Plug Munesoft into any AI ecosystem — bidirectionally. Use Munesoft tools inside other
frameworks, or wrap external frameworks as Munesoft tools.

```js
const { createBridge } = require("@munesoft/agent");

const bridge = createBridge("langchain");
const tools  = bridge.toTools(agent.registry);   // → DynamicStructuredTool[]

const mcp    = createBridge("mcp");
const handler = mcp.createServerHandler(agent.registry); // serve tools over MCP
```

**Agent frameworks:** LangChain · LangGraph · CrewAI · Microsoft AutoGen · OpenAI Agents SDK ·
OpenAI Swarm · LlamaIndex · Semantic Kernel · Haystack · SmolAgents · Agno · MetaGPT ·
SuperAGI · AgentGPT · OpenDevin · Flowise · Dust
**Protocols:** Model Context Protocol (MCP) · Linux Foundation AAIF
**Automation:** n8n · Zapier · Make (Integromat)

The Zapier bridge uses Zapier's AI Actions API, which Zapier's documentation has replaced with
Zapier MCP. For new projects, connect an MCP client to Zapier and import its tools with `MCPDiscovery`.

```js
const { listBridges } = require("@munesoft/agent");
listBridges();
```

---

## Multi-Agent Orchestration

```js
const { Orchestrator } = require("@munesoft/agent");

const orch = new Orchestrator();
orch.register("research", researchAgent)
    .register("summary",  summaryAgent);

// Sequential pipeline
await orch.pipeline([
  { agent: "research", input: "research AI trends" },
  { agent: "summary",  input: (prev) => `summarize: ${JSON.stringify(prev.output)}` },
]);

// Parallel
await orch.parallel([
  { agent: "analyst", input: "analyze fintech" },
  { agent: "analyst", input: "analyze healthtech" },
]);

// Function or LLM routing, and handoff
await orch.route(input, (i, agents) => i.includes("analyze") ? "analyst" : "research");
await orch.llmRoute(input, llm, { research: "find info", analyst: "analyze data" });
orch.enableHandoff("research", ["analyst"]);
```

---

## Visual Workflow Builder

```js
const { WorkflowBuilder } = require("@munesoft/agent");

const workflow = new WorkflowBuilder({ name: "Support Ticket Flow" })
  .start("start")
  .agent("triage",    { agent: "triage",  input: (ctx) => ctx.issue })
  .condition("check", { condition: (ctx) => ctx.triage_output?.priority === "high", onTrue: "escalate", onFalse: "queue" })
  .agent("escalate",  { agent: "urgent",  input: (ctx) => ctx.triage_output?.ticketId })
  .agent("queue",     { agent: "normal",  input: (ctx) => ctx.triage_output?.ticketId })
  .transform("enrich", (ctx) => ({ ...ctx, processedAt: new Date().toISOString() }))
  .end("end")
  .connect("start","triage").connect("triage","check")
  .connect("escalate","enrich").connect("queue","enrich").connect("enrich","end")
  .build();

const result = await workflow.execute(orchestrator, { issue: "server is down URGENT" });
console.log(workflow.diagram());  // text diagram
const json = workflow.toJSON();   // export for a visual editor
```

---

## Events

```js
agent.events.on("intent.parsed",  ({ intent }) => {});
agent.events.on("tool.executed",  ({ tool, success, duration }) => {});
agent.events.on("verify.checked", ({ passed, score }) => {});
agent.events.on("repair.attempt", ({ attempt, feedback }) => {});
agent.events.on("*",              ({ event, ...data }) => {}); // all events

await agent.events.emitAsync("custom", { data });                 // await async handlers
const payload = await agent.events.waitFor("agent.run", { timeout: 5000 });
```

---

## Streaming

```js
await agent.stream("Send invoice to John for $200", (stage, data) => {
  if (stage === "intent")   console.log("Action:", data.intent.action);
  if (stage === "routing")  console.log("Routed via:", data.decision.strategy);
  if (stage === "verified") console.log("Verified:", data.passed);
  if (stage === "done")     console.log("Done in", data.response.duration, "ms");
});
```

---

## Project Structure

```
@munesoft/agent/
├── index.js                    # Barrel — every public export
├── index.d.ts                  # TypeScript definitions
├── llms.txt                    # Machine-readable overview for LLMs
├── packages/
│   ├── core/                   # Agent + verify/repair loop + Execution Engine
│   ├── intent/                 # Intent Parser (rules · LLM · function calling)
│   ├── router/                 # Router Brain (scored resolution + schema validation)
│   ├── verify/                 # Verification System + check factories
│   ├── memory/                 # MemoryLayer (namespaces, TTL) + adapters (atomic file writes)
│   ├── session/                # SessionStore, recorder, recall tool, history-research agent
│   ├── coordination/           # FileCoordinator, safeParallel, researchThenEdit
│   ├── guardrails/             # Sanitization, secret redaction, rate limits, validators
│   ├── tools/                  # Tool Registry (aliases, tags)
│   ├── events/                 # Event Bus (emitAsync, waitFor, wildcard)
│   ├── orchestrator/           # Multi-agent orchestrator (file-aware parallel)
│   ├── schema/                 # defineTool + JSON Schema conversion
│   ├── workflow/               # Visual Workflow Builder
│   ├── integrations/           # Opt-in munesoft-stack adapters (lazy-loaded)
│   └── llm/
│       ├── index.js            # Factory: createLLM, createBridge, listProviders/Bridges
│       ├── base.js             # BaseLLMAdapter
│       ├── http.js             # Shared fetch layer: retries, timeouts, abort, streaming
│       ├── providers/          # 21 LLM provider adapters
│       └── bridges/            # 22 framework bridges
├── examples/
│   ├── invoice-agent.js        support-agent.js     multi-agent.js
│   ├── workflow.js             verified-agent.js    research-then-edit.js
│   └── stack-agent.js          # Full munesoft-stack showcase
└── tests/
    ├── run-*.js                # Core, v2, power-feature, orchestration and stack suites
    ├── providers.test.js       # Every provider against a local mock server
    ├── regressions.test.js     # Behaviour fixed or added in 4.0
    └── types/                  # TypeScript checks for index.d.ts
```

---

## Testing

```bash
npm test                   # framework tests; no API keys or network needed
npm run test:integrations  # munesoft-stack adapters (skips packages you don't have)
npm run test:types         # type definitions
npm run test:all           # everything

npm run example            # invoice agent
npm run example:verified   # router brain + verification + auto-repair
npm run example:research   # session memory + file-safe orchestration
npm run example:stack      # full munesoft-stack integration
```

---

## Power Features

The framework now includes optional, zero-dependency building blocks for production-grade agents:

- **Durable workflows** — checkpoint to memory or disk and resume failed workflow nodes with `runDurable()`, `MemoryCheckpointStore`, or `FileCheckpointStore`.
- **Human approval gates** — use `ApprovalPolicy` to allow, deny, or request approval for sensitive tools and tagged actions.
- **Model routing and fallbacks** — `ModelRouter` selects models by policy and automatically falls back when a provider fails or its circuit is cooling down.
- **Observability and evaluations** — `TraceCollector` captures lifecycle events, spans, token usage, cost, and OTLP-shaped exports; `Evaluator` runs weighted quality metrics.
- **Async streaming** — consume agent lifecycle progress and the final response through `agent.streamEvents()` or `streamAgent()` as an async iterator.
- **Schema-first tools** — `defineTool()` accepts JSON Schema, Zod, or any [Standard Schema](https://standardschema.dev) validator, sends the full schema to the model, and validates inputs before handlers run. Zod 4 exports its own JSON Schema; with Zod 3 or Valibot, pass `jsonSchema` as well so the model sees the parameters.
- **MCP discovery** — `MCPDiscovery` discovers tools from multiple MCP clients (following pagination) and safely namespaces them in a `ToolRegistry`. Tool errors are thrown as `MCPToolError`.
- **Plugins** — `PluginRegistry` installs and removes reusable tools, agents, workflows, memory adapters, and policy bundles.

```js
const {
  ApprovalPolicy, ModelRouter, TraceCollector, Evaluator,
  FileCheckpointStore, runDurable, defineTool,
  MCPDiscovery, PluginRegistry,
} = require("@munesoft/agent");

const approval = new ApprovalPolicy({
  rules: [{ tags: ["destructive"], decision: "ask" }],
  approve: async ({ tool }) => confirmInYourUI(tool.name),
});

const agent = createAgent({ name: "operator", approval, tools: [
  defineTool({
    name: "deploy", description: "Deploy a service",
    jsonSchema: { type: "object", required: ["service"], properties: { service: { type: "string" } } },
    options: { tags: ["destructive"] },
    handler: async ({ service }) => deploy(service),
  }),
] });

for await (const update of agent.streamEvents("deploy billing")) {
  renderProgress(update);
}
```

---

## Upgrading to 4.0

Most code runs unchanged. Check these:

- **Node.js 22 or newer** is required.
- **Default models changed** for nearly every provider, because the old ones are retired or about to be. Set `model` to keep a specific one.
- **OpenAI and Azure use the Responses API**, which current models need for tool calls. Pass `api: "chat"` for Chat Completions, or `apiVersion` for Azure's dated deployment route. A custom OpenAI `baseURL` still uses Chat Completions.
- **`temperature` (0.2) and `maxTokens` (1024) are no longer sent by default.** Set them if you relied on them.
- **ERNIE** needs only an API key now; passing `secretKey` keeps the older route.
- **Agent `execution` options now apply to tools.** They were silently ignored, so `retries` you set there will start taking effect.
- **`Orchestrator.parallel()` now honours `files`**, rejecting tasks that claim the same file.
- **Failed handoffs, MCP tool errors and non-2xx webhook replies are now failures** instead of looking like results.

The full list is in the [changelog](./CHANGELOG.md).

---

## License

MIT © Munesoft
