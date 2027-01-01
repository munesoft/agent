"use strict";

/**
 * @munesoft/agent — Base LLM Adapter
 * All providers extend this. Provides HTTP, streaming, schema conversion, usage
 * reporting and intent helpers.
 */

const { LLMError, LLMConfigError } = require("./errors");
const { joinURL, requestJSON, requestLines } = require("./http");
const { toJsonSchema } = require("../schema/json-schema");

/** Pull the JSON out of a reply that may be fenced or wrapped in prose. */
function extractJSON(text) {
  try { JSON.parse(text); return text; } catch { /* not bare JSON */ }
  const match = text.match(/```(?:json)?\s*([\s\S]*?)```/) || text.match(/(\{[\s\S]*\})/);
  return match ? match[1].trim() : text;
}

class BaseLLMAdapter {
  constructor(opts = {}) {
    this.model          = opts.model;
    // Sampling and output limits are sent only when set: most current reasoning models
    // reject `temperature`, and a low token cap can be spent entirely on reasoning.
    this.temperature    = opts.temperature;
    this.maxTokens      = opts.maxTokens;
    this.effort         = opts.effort;
    this.requestTimeout = opts.requestTimeout ?? 120000;
    this.maxRetries     = opts.maxRetries     ?? 2;
    this.headers        = opts.headers        || {};
    this.extraBody      = opts.extraBody      || {};
    this.onUsage        = typeof opts.onUsage === "function" ? opts.onUsage : null;
    this.debug          = opts.debug          || false;
  }

  async complete(_args) {
    throw new Error(`${this.constructor.name} must implement complete()`);
  }

  async functionCall(_args) {
    throw new Error(`${this.constructor.name} must implement functionCall()`);
  }

  /** Yield text as it is generated. Providers without native streaming yield once. */
  async *stream(args) {
    yield await this.complete(args);
  }

  // ── Schema helpers ─────────────────────────────────────────────────────────

  _toOpenAIFunctions(tools) {
    return tools.map(t => ({ name: t.name, description: t.description, parameters: toJsonSchema(t) }));
  }

  _toClaudeTools(tools) {
    return tools.map(t => ({ name: t.name, description: t.description, input_schema: toJsonSchema(t) }));
  }

  _toGeminiTools(tools) {
    return tools.map(t => ({ name: t.name, description: t.description, parametersJsonSchema: toJsonSchema(t) }));
  }

  // ── Intent helpers ─────────────────────────────────────────────────────────

  _intent(name, args, raw) {
    return { action: name, params: args || {}, confidence: 0.95, raw };
  }

  _unknown(raw) {
    return { action: "unknown", params: {}, confidence: 0, raw };
  }

  /** Build an intent from a tool call whose arguments arrive as a JSON string or object. */
  _intentFromCall(name, args, raw) {
    if (typeof args !== "string") return this._intent(name, args, raw);
    try { return this._intent(name, JSON.parse(args || "{}"), raw); }
    catch (cause) { throw new LLMError(`${this.constructor.name}: model returned invalid JSON arguments for "${name}"`, { code: "invalid_arguments", cause }); }
  }

  /** Return text, or explain why there is none instead of handing back null. */
  _text(text, reason) {
    if (typeof text === "string" && text) return text;
    throw new LLMError(`${this.constructor.name}: model returned no text${reason ? ` (${reason})` : ""}`, { code: reason || "empty" });
  }

  _reportUsage(inputTokens, outputTokens, model) {
    if (!this.onUsage || (inputTokens == null && outputTokens == null)) return;
    try { this.onUsage({ provider: this.constructor.name, model: model || this.model, inputTokens: inputTokens || 0, outputTokens: outputTokens || 0 }); }
    catch (error) { if (this.debug) console.warn("[LLM] onUsage handler failed:", error.message); }
  }

  // ── HTTP helpers ───────────────────────────────────────────────────────────

  _requestOptions(headers, body, opts) {
    return {
      label: this.constructor.name, body,
      headers: { ...headers, ...this.headers },
      timeout: this.requestTimeout, maxRetries: this.maxRetries, ...opts,
    };
  }

  async _post(host, requestPath, headers, body, opts = {}) {
    return requestJSON(joinURL(host, requestPath), this._requestOptions(headers, body, opts));
  }

  _postStream(host, requestPath, headers, body, opts = {}) {
    return requestLines(joinURL(host, requestPath), this._requestOptions(headers, body, opts));
  }
}

module.exports = { BaseLLMAdapter, extractJSON, LLMError, LLMConfigError };
