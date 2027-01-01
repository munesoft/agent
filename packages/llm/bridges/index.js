"use strict";

/**
 * @munesoft/agent — Framework Bridges
 *
 * Bidirectional adapters so Munesoft agents can:
 * (A) USE external frameworks as a tool/backend
 * (B) BE USED by external frameworks as a tool/node
 */

const { requestJSON } = require("../http");
const { toJsonSchema, normalizeField } = require("../../schema/json-schema");
const { listAllTools, toLocalTool } = require("../../mcp-discovery/tools");

// ── Base Bridge ───────────────────────────────────────────────────────────────

class BaseBridge {
  constructor(name, opts = {}) {
    this.name           = name;
    this.debug          = opts.debug || false;
    this.requestTimeout = opts.requestTimeout ?? 120000;
  }

  log(...args) { if (this.debug) console.log(`[Bridge:${this.name}]`, ...args); }

  /** Map every registered tool to a framework's own shape; `call` runs the tool. */
  _export(registry, shape) {
    this.log(`Exporting ${registry.list().length} tool(s)`);
    return registry.list().map(t => shape(t, (args, context = {}) => registry.get(t.name).handler(args ?? {}, context)));
  }

  /** POST (or GET) JSON to a remote endpoint. Not retried: most of these trigger actions. */
  _request(url, { headers = {}, body, method = "POST", signal } = {}) {
    return requestJSON(String(url), {
      label: `${this.constructor.name}`, method, body, signal, lenient: true,
      headers: Object.fromEntries(Object.entries(headers).filter(([, value]) => value)),
      timeout: this.requestTimeout,
    });
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

const unknown   = (raw, params = {}) => ({ action: "unknown", params, confidence: 0, raw });
const asText    = value => (typeof value === "string" ? value : JSON.stringify(value));
const json      = value => JSON.stringify(value) ?? "null";
const outcome   = result => json(result.output ?? result.error?.message ?? null);
const asArgs    = input => (typeof input === "string" ? { input } : input);
const parseArgs = args => (typeof args === "string" ? JSON.parse(args || "{}") : args || {});

/** Wrap an external callable that takes one text field as a Munesoft tool. */
const textTool = (name, description, field, handler, extra = {}) => ({ name, description, schema: { [field]: "string" }, handler, ...extra });

// ── LangChain ─────────────────────────────────────────────────────────────────

class LangChainBridge extends BaseBridge {
  constructor(opts = {}) { super("LangChain", opts); }

  /** Tool fields for LangChain: `bridge.toTools(agent.registry).map(t => new DynamicStructuredTool(t))` */
  toTools(registry) {
    return this._export(registry, (t, call) => ({
      name: t.name, description: t.description, schema: toJsonSchema(t),
      func: async args => json(await call(args)),
      _type: "DynamicStructuredTool",
    }));
  }

  /** Wrap a LangChain agent as an LLM provider; it handles intent resolution. */
  fromAgent(langchainAgent) {
    const invoke = ({ user, signal }) => langchainAgent.invoke({ input: user }, signal ? { signal } : undefined);
    return {
      async complete(args) {
        const result = await invoke(args);
        return result.output || result.text || json(result);
      },
      async functionCall(args) {
        const result = await invoke(args);
        const call = result.toolCalls?.[0];
        return call ? { action: call.name, params: call.args || {}, confidence: 0.9, raw: args.user }
          : unknown(args.user, { response: result.output || "" });
      },
    };
  }

  /** Expose a whole Munesoft agent as one LangChain tool. */
  fromMunesoftAgent(agent, name, description) {
    return { name, description, func: async input => outcome(await agent.run(input)) };
  }
}

// ── LangGraph ─────────────────────────────────────────────────────────────────

class LangGraphBridge extends BaseBridge {
  constructor(opts = {}) { super("LangGraph", opts); }

  /** `graph.addNode("myAgent", bridge.toNode(agent))` */
  toNode(agent) {
    return async state => {
      const input  = state.messages?.at(-1)?.content || state.input || "";
      const result = await agent.run(input, { langGraphState: state });
      return {
        ...state,
        messages: [...(state.messages || []), { role: "ai", content: outcome(result) }],
        lastOutput: result.output, lastTool: result.tool, success: result.success,
      };
    };
  }

  /** Wrap a compiled graph as a Munesoft tool. */
  fromGraph(graph, name, description) {
    return textTool(name, description, "input", async ({ input }, context) => {
      const result = await graph.invoke({ messages: [{ role: "human", content: input }] }, context?.signal ? { signal: context.signal } : undefined);
      return { output: result.messages?.at(-1)?.content || result };
    });
  }
}

// ── CrewAI ────────────────────────────────────────────────────────────────────

class CrewAIBridge extends BaseBridge {
  constructor(opts = {}) { super("CrewAI", opts); }

  toCrewTools(registry) {
    return this._export(registry, (t, call) => ({
      name: t.name, description: t.description,
      run: async input => json(await call(asArgs(input))),
    }));
  }

  toCrewAgent(agent, config = {}) {
    return {
      role:      config.role      || "AI Agent",
      goal:      config.goal      || "Complete the assigned task",
      backstory: config.backstory || "A reliable Munesoft-powered AI agent",
      tools:     this.toCrewTools(agent.registry),
      execute_task: async task => outcome(await agent.run(task.description || task)),
    };
  }

  fromCrew(crew, name, description) {
    return textTool(name, description, "task", async ({ task }) => {
      const result = await crew.kickoff({ inputs: { task } });
      return { result: result.raw || json(result) };
    });
  }
}

// ── Microsoft AutoGen ─────────────────────────────────────────────────────────

class AutoGenBridge extends BaseBridge {
  constructor(opts = {}) { super("AutoGen", opts); }

  toFunctionMap(registry) {
    return Object.fromEntries(this._export(registry, (t, call) => [t.name, async args => json(await call(args))]));
  }

  toToolSchemas(registry) {
    return this._export(registry, t => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: toJsonSchema(t) },
    }));
  }

  fromAgent(autogenAgent, name, description) {
    return textTool(name, description, "message", async ({ message }) => {
      const result = await autogenAgent.run(message);
      return { response: result.summary || result };
    });
  }
}

// ── OpenAI Agents SDK ─────────────────────────────────────────────────────────

class OpenAIAgentsBridge extends BaseBridge {
  constructor(opts = {}) { super("OpenAIAgents", opts); }

  toTools(registry) {
    return this._export(registry, (t, call) => ({
      type: "function", name: t.name, description: t.description, parameters: toJsonSchema(t),
      execute: async args => json(await call(args)),
    }));
  }

  fromRunner(runner) {
    return {
      async complete({ user }) {
        const result = await runner.run(user);
        return result.finalOutput || result;
      },
      async functionCall({ user }) {
        const result = await runner.run(user);
        const call = result.toolCalls?.[0]?.function;
        return call ? { action: call.name, params: parseArgs(call.arguments), confidence: 0.95, raw: user } : unknown(user);
      },
    };
  }
}

// ── OpenAI Swarm ──────────────────────────────────────────────────────────────

class SwarmBridge extends BaseBridge {
  constructor(opts = {}) { super("OpenAISwarm", opts); }

  toSwarmAgent(agent, config = {}) {
    return {
      name:         config.name         || "Munesoft Agent",
      instructions: config.instructions || "Complete the user's request using available tools.",
      functions: this._export(agent.registry, (t, call) => Object.assign(async args => json(await call(args)), {
        __name: t.name, __description: t.description, __schema: toJsonSchema(t),
      })),
    };
  }

  fromSwarm(swarmClient, agentDef, name, description) {
    return textTool(name, description, "message", async ({ message }) => {
      const result = await swarmClient.run({ agent: agentDef, messages: [{ role: "user", content: message }] });
      return { response: result.messages?.at(-1)?.content || result };
    });
  }
}

// ── LlamaIndex ────────────────────────────────────────────────────────────────

class LlamaIndexBridge extends BaseBridge {
  constructor(opts = {}) { super("LlamaIndex", opts); }

  toTools(registry) {
    return this._export(registry, (t, call) => {
      const parameters = toJsonSchema(t);
      return {
        metadata: { name: t.name, description: t.description, parameters, fn_schema: parameters },
        call: async kwargs => json(await call(kwargs)),
      };
    });
  }

  fromQueryEngine(queryEngine, name, description) {
    return textTool(name, description, "query", async ({ query }) => {
      const response = await queryEngine.query(query);
      return { answer: response.toString(), sourceNodes: response.sourceNodes?.map(n => n.text) || [] };
    });
  }

  fromAgent(llamaAgent) {
    const chat = async user => (await llamaAgent.chat({ message: user })).response || "";
    return {
      complete:     async ({ user }) => chat(user),
      functionCall: async ({ user }) => unknown(user, { response: await chat(user) }),
    };
  }
}

// ── Microsoft Semantic Kernel ─────────────────────────────────────────────────

class SemanticKernelBridge extends BaseBridge {
  constructor(opts = {}) { super("SemanticKernel", opts); }

  toKernelFunctions(registry) {
    return this._export(registry, (t, call) => ({
      name: t.name, description: t.description,
      parameters: Object.entries(t.schema || {}).map(([name, definition]) => {
        const field = normalizeField(definition);
        return { name, description: field.description || name, type: field.type || "string", isRequired: field.required };
      }),
      invoke: async context => json(await call(Object.fromEntries(
        Object.keys(t.schema || {}).map(key => [key, context.variables.get(key)])
      ))),
    }));
  }

  fromKernel(kernel, functionName) {
    return {
      async complete({ user }) {
        const result = await kernel.invokeAsync(functionName, { input: user });
        return result.getStringResult?.() || result.toString();
      },
      functionCall: async ({ user }) => unknown(user),
    };
  }
}

// ── Haystack ──────────────────────────────────────────────────────────────────

class HaystackBridge extends BaseBridge {
  constructor(opts = {}) { super("Haystack", opts); }

  toComponents(registry) {
    return this._export(registry, (t, call) => ({
      name: t.name, description: t.description,
      input_types:  Object.fromEntries(Object.entries(t.schema || {}).map(([k, d]) => [k, normalizeField(d).type || "string"])),
      output_types: { result: "Any" },
      run: async args => ({ result: await call(args) }),
    }));
  }

  fromPipeline(pipeline, name, description) {
    return textTool(name, description, "query", async ({ query }) => {
      const result = await pipeline.run({ query });
      return { answer: result.answers?.[0]?.answer || json(result) };
    });
  }
}

// ── Model Context Protocol ────────────────────────────────────────────────────

class MCPBridge extends BaseBridge {
  constructor(opts = {}) {
    super("MCP", opts);
    this.serverUrl = opts.serverUrl || null;
    this.transport = opts.transport || "stdio";
  }

  /** Munesoft tools as MCP tool definitions. */
  toMCPTools(registry) {
    return { tools: this._export(registry, t => ({ name: t.name, description: t.description, inputSchema: toJsonSchema(t) })) };
  }

  /** Handlers for tools/list and tools/call, ready for an @modelcontextprotocol/sdk server. */
  createServerHandler(registry) {
    return {
      listTools: async () => this.toMCPTools(registry),
      callTool: async ({ name, arguments: args }) => {
        const tool = registry.get(name);
        if (!tool) return { content: [{ type: "text", text: `Tool "${name}" not found` }], isError: true };
        try {
          const result = await tool.handler(args || {}, {});
          const isObject = result !== null && typeof result === "object" && !Array.isArray(result);
          return { content: [{ type: "text", text: asText(result) ?? "" }], ...(isObject ? { structuredContent: result } : {}) };
        } catch (err) {
          return { content: [{ type: "text", text: err.message }], isError: true };
        }
      },
    };
  }

  /** Register every tool of a connected MCP client into a ToolRegistry. */
  async importFromServer(mcpClient, registry) {
    for (const definition of await listAllTools(mcpClient)) {
      if (registry.has(definition.name)) continue;
      registry.register(toLocalTool(mcpClient, definition));
      this.log(`Imported MCP tool: ${definition.name}`);
    }
    return registry;
  }
}

// ── n8n ───────────────────────────────────────────────────────────────────────

class N8NBridge extends BaseBridge {
  constructor(opts = {}) {
    super("n8n", opts);
    this.webhookUrl = opts.webhookUrl || process.env.N8N_WEBHOOK_URL;
    this.apiKey     = opts.apiKey     || process.env.N8N_API_KEY;
  }

  /** A tool that calls an n8n webhook workflow. */
  webhookTool(name, description, webhookUrl) {
    const url = new URL(webhookUrl || this.webhookUrl);
    return {
      name, description,
      schema: { data: { type: "object", required: false } },
      handler: async ({ data = {} }, context) => this._request(url, { headers: { "X-N8N-API-KEY": this.apiKey }, body: data, signal: context?.signal }),
      options: { tags: ["n8n", "webhook"] },
    };
  }

  /** An n8n HTTP Request node (JSON) that calls a hosted Munesoft agent. */
  exportNodeDefinition(agent, baseUrl) {
    return {
      type: "n8n-nodes-base.httpRequest",
      name: "Munesoft Agent",
      parameters: {
        method: "POST", url: `${baseUrl}/agent/run`, sendBody: true,
        bodyParameters: { parameters: [{ name: "input", value: "={{ $json.input }}" }] },
      },
    };
  }
}

// ── Zapier ────────────────────────────────────────────────────────────────────

/**
 * Zapier's AI Actions (NLA) API. Zapier's documentation now covers Zapier MCP instead: for
 * new work, connect an MCP client to it and import the tools with MCPDiscovery.
 */
class ZapierBridge extends BaseBridge {
  constructor(opts = {}) {
    super("Zapier", opts);
    this.nlaApiKey = opts.nlaApiKey || process.env.ZAPIER_NLA_API_KEY;
    this.baseURL   = opts.baseURL   || "https://nla.zapier.com";
  }

  _nla(path, opts) { return this._request(this.baseURL + path, { headers: { "X-API-Key": this.nlaApiKey }, ...opts }); }

  nlaTool(name, description, actionId) {
    return {
      name, description,
      schema: { instructions: "string", params: { type: "object", required: false } },
      handler: async ({ instructions, params = {} }, context) => {
        const data = await this._nla(`/api/v1/exposed/${actionId}/execute/`, { body: { instructions, ...params }, signal: context?.signal });
        return { result: data.result || data, status: data.status };
      },
      options: { tags: ["zapier", "automation"] },
    };
  }

  /** List the account's exposed actions and register each as a tool. */
  async importActions(registry) {
    const data = await this._nla("/api/v1/exposed/", { method: "GET" });
    for (const action of data.results || []) {
      if (registry.has(action.id)) continue;
      registry.register(textTool(action.id, action.description || action.operation_id, "instructions",
        async ({ instructions }, context) => this._nla(`/api/v1/exposed/${action.id}/execute/`, { body: { instructions }, signal: context?.signal }),
        { options: { tags: ["zapier"] } }));
    }
    return registry;
  }
}

// ── Make (Integromat) ─────────────────────────────────────────────────────────

class MakeBridge extends BaseBridge {
  constructor(opts = {}) {
    super("Make", opts);
    this.apiKey = opts.apiKey || process.env.MAKE_API_KEY;
    this.region = opts.region || "eu1";
  }

  /** A tool that triggers a Make scenario webhook. */
  webhookTool(name, description, webhookUrl) {
    const url = new URL(webhookUrl);
    return {
      name, description,
      schema: { data: { type: "object", required: false } },
      handler: async ({ data = {} }, context) => ({ triggered: true, result: await this._request(url, { body: data, signal: context?.signal }) }),
      options: { tags: ["make", "automation"] },
    };
  }
}

// ── Hugging Face smolagents ───────────────────────────────────────────────────

class SmolAgentsBridge extends BaseBridge {
  constructor(opts = {}) { super("SmolAgents", opts); }

  toTools(registry) {
    return this._export(registry, (t, call) => ({
      name: t.name, description: t.description, inputs: toJsonSchema(t).properties, output_type: "any",
      forward: async args => json(await call(args)),
    }));
  }

  fromAgent(smolAgent) {
    return {
      complete:     async ({ user }) => asText(await smolAgent.run(user)),
      functionCall: async ({ user }) => unknown(user),
    };
  }
}

// ── Agno (formerly phidata) ───────────────────────────────────────────────────

class AgnoBridge extends BaseBridge {
  constructor(opts = {}) { super("Agno", opts); }

  toTools(registry) {
    return this._export(registry, (t, call) => ({
      name: t.name, description: t.description, parameters: toJsonSchema(t),
      entrypoint: async args => json(await call(args)),
    }));
  }

  fromAgent(agnoAgent, name, description) {
    return textTool(name, description, "message", async ({ message }) => {
      const result = await agnoAgent.run(message);
      return { response: result.content || result };
    });
  }
}

// ── MetaGPT ───────────────────────────────────────────────────────────────────

class MetaGPTBridge extends BaseBridge {
  constructor(opts = {}) { super("MetaGPT", opts); }

  toAction(tool) {
    return { name: tool.name, desc: tool.description, run: async args => json(await tool.handler(args, {})) };
  }

  fromRole(role, name, description) {
    return textTool(name, description, "instruction", async ({ instruction }) => ({ output: await role.run(instruction) }));
  }
}

// ── Flowise ───────────────────────────────────────────────────────────────────

class FlowiseBridge extends BaseBridge {
  constructor(opts = {}) {
    super("Flowise", opts);
    this.apiUrl = opts.apiUrl || process.env.FLOWISE_API_URL;
    this.apiKey = opts.apiKey || process.env.FLOWISE_API_KEY;
  }

  chatflowTool(name, description, chatflowId) {
    return {
      name, description,
      schema: { question: "string", history: { type: "array", required: false } },
      handler: async ({ question, history = [] }, context) => {
        const result = await this._request(`${String(this.apiUrl).replace(/\/+$/, "")}/api/v1/prediction/${chatflowId}`, {
          headers: { Authorization: this.apiKey && `Bearer ${this.apiKey}` }, body: { question, history }, signal: context?.signal,
        });
        return { answer: result.text || result.answer || json(result) };
      },
      options: { tags: ["flowise"] },
    };
  }
}

// ── SuperAGI ──────────────────────────────────────────────────────────────────

class SuperAGIBridge extends BaseBridge {
  constructor(opts = {}) {
    super("SuperAGI", opts);
    this.apiUrl = opts.apiUrl || process.env.SUPERAGI_API_URL;
    this.apiKey = opts.apiKey || process.env.SUPERAGI_API_KEY;
  }

  toToolkitTools(registry) {
    return this._export(registry, (t, call) => ({
      name: t.name, description: t.description, args_schema: toJsonSchema(t),
      execute: async args => json(await call(args)),
    }));
  }
}

// ── AAIF agent cards ──────────────────────────────────────────────────────────

class AAIFBridge extends BaseBridge {
  constructor(opts = {}) {
    super("AAIF", opts);
    this.agentId  = opts.agentId  || `munesoft-agent-${Date.now()}`;
    this.endpoint = opts.endpoint || null;
  }

  /** A discovery manifest describing the agent and its tools. */
  toAgentCard(agent, config = {}) {
    return {
      schemaVersion: "1.0",
      id:            config.id          || this.agentId,
      name:          config.name        || "Munesoft Agent",
      description:   config.description || "A Munesoft-powered AI agent",
      version:       config.version     || require("../../../package.json").version,
      provider:      { name: "Munesoft", url: "https://github.com/munesoft/agent" },
      capabilities:  { streaming: true, functionCalling: true, multiAgent: true, memory: true },
      skills:        this._export(agent.registry, t => ({ id: t.name, name: t.name, description: t.description, inputSchema: toJsonSchema(t) })),
      endpoints:     this.endpoint ? [{ protocol: "http", url: this.endpoint }] : [],
      createdAt:     new Date().toISOString(),
    };
  }

  /** Wrap a remote agent, described by its card, as a tool. */
  fromRemoteAgent(agentCard, name, description) {
    const endpoint = agentCard.endpoints?.[0]?.url;
    return {
      name:        name || agentCard.name,
      description: description || agentCard.description,
      schema:      { input: "string", skill: { type: "string", required: false } },
      handler: async ({ input, skill }, context) => {
        if (!endpoint) throw new Error(`AAIF agent "${agentCard.name}" has no endpoint configured`);
        return this._request(`${endpoint.replace(/\/+$/, "")}/run`, { body: { input, skill }, signal: context?.signal });
      },
      options: { tags: ["aaif", "remote"] },
    };
  }
}

// ── OpenDevin / OpenHands ─────────────────────────────────────────────────────

class OpenDevinBridge extends BaseBridge {
  constructor(opts = {}) { super("OpenDevin", opts); }

  toTools(registry) {
    return this._export(registry, (t, call) => ({
      function: { name: t.name, description: t.description, parameters: toJsonSchema(t) },
      execute: async args => ({ type: "tool_result", content: json(await call(args)) }),
    }));
  }
}

// ── AgentGPT ──────────────────────────────────────────────────────────────────

class AgentGPTBridge extends BaseBridge {
  constructor(opts = {}) { super("AgentGPT", opts); }

  toTasks(registry) {
    return this._export(registry, (t, call) => ({
      taskDescription: t.description, tool: t.name,
      execute: async taskInput => ({ result: json(await call(asArgs(taskInput))), completed: true }),
    }));
  }
}

// ── Dust ──────────────────────────────────────────────────────────────────────

class DustBridge extends BaseBridge {
  constructor(opts = {}) {
    super("Dust", opts);
    this.apiKey      = opts.apiKey      || process.env.DUST_API_KEY;
    this.workspaceId = opts.workspaceId || process.env.DUST_WORKSPACE_ID;
    this.baseURL     = opts.baseURL     || "https://dust.tt";
  }

  appTool(name, description, appId, specHash) {
    return {
      name, description,
      schema: { input: { type: "object", required: false } },
      handler: async ({ input = {} }, context) => this._request(`${this.baseURL}/api/v1/w/${this.workspaceId}/apps/${appId}/runs`, {
        headers: { Authorization: `Bearer ${this.apiKey}` },
        body: { specification_hash: specHash, config: {}, inputs: [input] },
        signal: context?.signal,
      }),
      options: { tags: ["dust"] },
    };
  }
}

module.exports = {
  LangChainBridge, LangGraphBridge, CrewAIBridge, AutoGenBridge,
  OpenAIAgentsBridge, SwarmBridge, LlamaIndexBridge, SemanticKernelBridge,
  HaystackBridge, MCPBridge, N8NBridge, ZapierBridge, MakeBridge,
  SmolAgentsBridge, AgnoBridge, MetaGPTBridge, FlowiseBridge,
  SuperAGIBridge, AAIFBridge, OpenDevinBridge, AgentGPTBridge, DustBridge,
};
