"use strict";

const { randomUUID }      = require("node:crypto");
const { IntentParser }    = require("../intent");
const { ToolRegistry }    = require("../tools");
const { ActionRouter }    = require("../router");
const { ExecutionEngine } = require("./execution");
const { MemoryLayer }     = require("../memory");
const { Guardrails }      = require("../guardrails");
const { EventBus }        = require("../events");
const { Verifier }        = require("../verify");
const { ApprovalDeniedError } = require("../approval");

/**
 * @munesoft/agent — Core Agent
 * sanitize → parse intent → guardrails → ROUTE (brain) → execute → VERIFY → repair → memory → events → response
 */

function createAgent(config = {}) {
  const debug = config.debug || false;

  // Registry
  const registry = new ToolRegistry();
  for (const tool of config.tools || []) registry.register(tool);

  // Intent parser — wire LLM if provided
  const parser = new IntentParser({
    llmProvider:        config.llmProvider || null,
    fallbackRules:      config.rules       || [],
    useFunctionCalling: config.useFunctionCalling !== false,
    debug,
  });

  // Router brain — accept a prebuilt router or routing options
  const router = config.router instanceof ActionRouter
    ? config.router
    : new ActionRouter(registry, { debug, ...(config.routing || {}) });

  // Execution engine
  const engine = new ExecutionEngine({ ...(config.execution || {}), debug });

  // Memory
  const memory = config.memory instanceof MemoryLayer
    ? config.memory
    : new MemoryLayer(config.memory || {});

  // Guardrails
  let guardrails = null;
  if (config.guardrails !== false) {
    guardrails = config.guardrails instanceof Guardrails
      ? config.guardrails
      : new Guardrails(typeof config.guardrails === "object" ? config.guardrails : {});
  }

  // Verification (optional) + auto-repair budget
  let verifier = null;
  if (config.verify) {
    verifier = config.verify instanceof Verifier ? config.verify : new Verifier(config.verify);
  }
  const maxRepairs = config.maxRepairs || 0;

  // Event bus — per-agent or shared
  const events = config.events instanceof EventBus ? config.events : new EventBus();
  const approval = config.approval || null;

  return new Agent({ name: config.name || "agent", registry, parser, router, engine, memory, guardrails, verifier, maxRepairs, events, approval, debug });
}

class Agent {
  constructor({ name, registry, parser, router, engine, memory, guardrails, verifier, maxRepairs, events, approval, debug }) {
    this.name       = name;
    this.registry   = registry;
    this.parser     = parser;
    this.router     = router;
    this.engine     = engine;
    this.memory     = memory;
    this.guardrails = guardrails;
    this.verifier   = verifier || null;
    this.maxRepairs = maxRepairs || 0;
    this.events     = events;
    this.approval   = approval;
    this.debug      = debug;
    this._middlewares = [];
    this._onError     = null;
  }

  /**
   * Run the full pipeline with a natural language input. Failures are returned on the
   * response (`success: false`, `error`), not thrown.
   * @param {string} input
   * @param {object} context  `sessionId`, `signal`, plus anything your tools need
   * @returns {Promise<AgentResponse>}
   */
  run(input, context = {}) { return this._run(input, context, () => {}); }

  /**
   * Same pipeline as run(), reporting each stage to a callback for real-time UIs.
   * @param {string} input
   * @param {Function} onEvent - (stage, data) => void
   * @returns {Promise<AgentResponse>}
   */
  stream(input, onEvent = () => {}, context = {}) { return this._run(input, context, onEvent); }

  async _run(input, context, onStage) {
    const sessionId  = context.sessionId || `sess_${randomUUID()}`;
    const runContext = { ...context, agent: this, memory: this.memory, sessionId };
    const start      = Date.now();
    const steps      = [];
    const publish    = (event, data) => this.events.emit(event, { ...data, sessionId });
    const respond    = fields => new AgentResponse({ input, steps, duration: Date.now() - start, sessionId, ...fields });

    onStage("start", { input });
    publish("agent.run", { input });

    try {
      // 1 — Sanitize
      const sanitized = this.guardrails ? this.guardrails.sanitizeInput(input) : String(input).trim();
      onStage("sanitized", { input: sanitized });
      this.memory.addMessage("user", sanitized);

      // 2 — Middleware
      let processed = sanitized;
      for (const mw of this._middlewares) processed = (await mw(processed, runContext)) || processed;

      // 3 — Parse and validate intent
      const intent = await this.parser.parse(processed, this.registry.list(), { signal: context.signal });
      if (this.debug) console.log("[Agent] Intent:", intent);
      onStage("intent", { intent });
      publish("intent.parsed", { intent });
      if (this.guardrails) this.guardrails.validateIntent(intent);

      // 4 — Route (brain)
      const { tool, args, decision } = await this.router.route(intent);
      onStage("routing", { tool: tool.name, args, decision });
      publish("tool.selected", { tool: tool.name, args, decision });

      // 5 — Approval
      await this._authorize({ agent: this, input: sanitized, intent, tool, args, context: runContext });

      // 6 — Execute + verify + (optional) repair loop
      let result, verification = null, repairs = 0;
      while (true) {
        result = await this.engine.execute(tool, args, runContext);
        onStage("executed", { tool: tool.name, success: result.success, output: result.output });
        publish("tool.executed", { tool: tool.name, success: result.success, duration: result.duration });
        steps.push({ attempt: repairs, tool: tool.name, success: result.success, output: result.output });

        if (this.guardrails && result.success) this.guardrails.validateOutput(result, tool);

        // No verifier, or the tool itself errored → nothing to verify/repair
        if (!this.verifier || !result.success) break;

        verification = await this.verifier.verify(result.output, { input: sanitized, tool: tool.name, args });
        onStage("verified", { passed: verification.passed, score: verification.score });
        publish("verify.checked", { passed: verification.passed, score: verification.score, feedback: verification.feedback });
        if (verification.passed || repairs >= this.maxRepairs) break;

        repairs++;
        onStage("repair", { attempt: repairs, feedback: verification.feedback });
        publish("repair.attempt", { attempt: repairs, feedback: verification.feedback });
        // Feed the verification failure back into the run context so the tool can adapt.
        runContext._verification = { failed: true, feedback: verification.feedback, previousOutput: result.output };
      }

      // 7 — Memory
      this.memory.set("last_action", tool.name);
      this.memory.set("last_result", result.toJSON());
      this.memory.addMessage("agent", result.success ? `Executed ${tool.name} successfully.` : `Failed: ${result.error?.message}`);
      publish("memory.updated", { keys: ["last_action", "last_result"] });

      const response = respond({
        success: result.success && (!verification || verification.passed),
        input: sanitized, intent, tool: tool.name, decision,
        output: result.output, error: result.error, verification, repairs,
      });
      onStage("done", { response });
      return response;

    } catch (err) {
      onStage("error", { error: err.message });
      publish("agent.error", { error: err.message });
      const handled = this._onError && await this._onError(err, { input, context: runContext });
      return handled || respond({ success: false, error: err });
    }
  }

  async _authorize(request) {
    if (!this.approval) return;
    if (typeof this.approval === "function") {
      if (await this.approval(request) !== true) throw new ApprovalDeniedError("Action was not approved", request);
    } else if (typeof this.approval.authorize === "function") await this.approval.authorize(request);
  }

  streamEvents(input, context = {}) { return require("../stream").streamAgent(this, input, context); }

  // ── Chainable config ───────────────────────────────────────────────────────
  addTool(tool)   { this.registry.register(tool); return this; }
  addCheck(spec)  { if (!this.verifier) this.verifier = new Verifier(); this.verifier.check(spec); return this; }
  use(fn)         { if (typeof fn !== "function") throw new Error("Middleware must be a function"); this._middlewares.push(fn); return this; }
  onError(fn)     { this._onError = fn; return this; }

  // ── Inspection ─────────────────────────────────────────────────────────────
  getHistory(n)   { return this.memory.getHistory(n); }
  reset()         { this.memory.clear(); return this; }
  inspect()       {
    return {
      tools:      this.registry.list().map(t => t.name),
      memory:     this.memory.snapshot(),
      guardrails: this.guardrails?.summary() || null,
      verifier:   this.verifier ? { checks: this.verifier.size } : null,
      history:    this.memory.getHistory(),
    };
  }
}

class AgentResponse {
  constructor({ success, input, intent = null, tool = null, decision, output = null, error, verification, steps, repairs, duration, sessionId }) {
    this.success      = success;
    this.input        = input;
    this.intent       = intent;
    this.tool         = tool;
    this.decision     = decision || null;
    this.output       = output;
    this.error        = error  || null;
    this.verification = verification || null;
    this.steps        = steps   || [];
    this.repairs      = repairs || 0;
    this.duration     = duration;
    this.sessionId    = sessionId;
    this.timestamp    = new Date().toISOString();
  }
  toJSON() {
    return { success: this.success, input: this.input, intent: this.intent, tool: this.tool,
      decision: this.decision, output: this.output,
      error: this.error ? { message: this.error.message, type: this.error.name } : null,
      verification: this.verification ? this.verification.toJSON() : null,
      repairs: this.repairs, duration: this.duration, sessionId: this.sessionId, timestamp: this.timestamp };
  }
}

module.exports = { createAgent, Agent, AgentResponse };
