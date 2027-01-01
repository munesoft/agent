"use strict";

/**
 * OpenAI-shaped providers. Almost every vendor exposes `/chat/completions`, so they share
 * OpenAICompatibleAdapter and differ only in the defaults declared at the bottom.
 */

const { BaseLLMAdapter, LLMError, LLMConfigError } = require("../base");

/** First non-empty environment variable from a list of names. */
function env(...names) {
  for (const name of names) if (process.env[name]) return process.env[name];
  return undefined;
}

// ── Chat Completions ──────────────────────────────────────────────────────────

class OpenAICompatibleAdapter extends BaseLLMAdapter {
  /**
   * @param {object} opts      user options
   * @param {object} defaults  { label, env, model, baseURL, path, keyOptional, tokenField }
   */
  constructor(opts = {}, defaults = {}) {
    super({ ...opts, model: opts.model || defaults.model });
    this.apiKey     = opts.apiKey   || env(...(defaults.env || []));
    this.baseURL    = opts.baseURL  || defaults.baseURL;
    this.chatPath   = opts.chatPath || defaults.path || "/v1/chat/completions";
    this.tokenField = defaults.tokenField || "max_tokens";
    const label = defaults.label || "OpenAI-compatible provider";
    if (!this.apiKey && !defaults.keyOptional) throw new LLMConfigError(`${label} requires apiKey`);
    if (!this.baseURL) throw new LLMConfigError(`${label} requires baseURL`);
    if (!this.model)   throw new LLMConfigError(`${label} requires model`);
  }

  _headers() { return this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}; }

  _chatBody({ system, user, format, schema, tools }) {
    return {
      model: this.model,
      messages: [...(system ? [{ role: "system", content: system }] : []), { role: "user", content: user }],
      ...(this.temperature === undefined ? {} : { temperature: this.temperature }),
      ...(this.maxTokens === undefined ? {} : { [this.tokenField]: this.maxTokens }),
      ...(this.effort ? { reasoning_effort: this.effort } : {}),
      ...(schema ? { response_format: { type: "json_schema", json_schema: { name: "response", schema, strict: true } } }
        : format === "json" ? { response_format: { type: "json_object" } } : {}),
      ...(tools ? { tools: this._toOpenAIFunctions(tools).map(f => ({ type: "function", function: f })), tool_choice: "auto" } : {}),
      ...this.extraBody,
    };
  }

  async _chat(args) {
    const data = await this._post(this.baseURL, this.chatPath, this._headers(), this._chatBody(args), { signal: args.signal });
    this._reportUsage(data.usage?.prompt_tokens, data.usage?.completion_tokens, data.model);
    const choice = data.choices?.[0];
    if (!choice?.message) throw new LLMError(`${this.constructor.name}: response contained no choices`);
    return choice;
  }

  async complete(args) {
    const { message, finish_reason: reason } = await this._chat({ ...args, tools: undefined });
    return this._text(message.content, message.refusal ? "refusal" : reason);
  }

  async functionCall(args) {
    const { message } = await this._chat({ ...args, format: undefined, schema: undefined });
    const call = message.tool_calls?.[0]?.function;
    return call ? this._intentFromCall(call.name, call.arguments, args.user) : this._unknown(args.user);
  }

  async *stream(args) {
    const body = { ...this._chatBody({ ...args, tools: undefined }), stream: true };
    for await (const event of this._postStream(this.baseURL, this.chatPath, this._headers(), body, { signal: args.signal })) {
      if (event.error) throw new LLMError(`${this.constructor.name}: ${event.error.message || "stream failed"}`);
      if (event.usage) this._reportUsage(event.usage.prompt_tokens, event.usage.completion_tokens, event.model);
      const text = event.choices?.[0]?.delta?.content;
      if (text) yield text;
    }
  }
}

// ── OpenAI ────────────────────────────────────────────────────────────────────

/**
 * Uses the Responses API against OpenAI itself: current reasoning models only accept tools
 * there. A custom `baseURL` switches to Chat Completions, which is what compatible servers
 * implement. Force either one with `api: "responses" | "chat"`.
 */
class OpenAIAdapter extends OpenAICompatibleAdapter {
  constructor(opts = {}, defaults = {}) {
    super(opts, {
      label: "OpenAI", env: ["OPENAI_API_KEY"], model: "gpt-6.2-sol",
      baseURL: "api.openai.com", tokenField: "max_completion_tokens", ...defaults,
    });
    this.responsesPath = opts.responsesPath || defaults.responsesPath || "/v1/responses";
    const custom = opts.baseURL && !/(^|\/\/)api\.openai\.com/i.test(opts.baseURL);
    this.api = opts.api || defaults.api || (custom ? "chat" : "responses");
    if (custom && !opts.api && !defaults.api) this.tokenField = "max_tokens";
    if (!["responses", "chat"].includes(this.api)) throw new LLMConfigError(`Unknown api "${this.api}" — use "responses" or "chat"`);
  }

  _responsesBody({ system, user, format, schema, tools }) {
    // JSON mode is rejected unless the prompt itself mentions JSON.
    const needsHint = format === "json" && !schema && !/json/i.test(`${system || ""} ${user}`);
    const instructions = [system, needsHint ? "Respond with JSON." : ""].filter(Boolean).join("\n");
    return {
      model: this.model,
      input: [...(instructions ? [{ role: "developer", content: instructions }] : []), { role: "user", content: user }],
      store: false,
      ...(this.temperature === undefined ? {} : { temperature: this.temperature }),
      ...(this.maxTokens === undefined ? {} : { max_output_tokens: this.maxTokens }),
      ...(this.effort ? { reasoning: { effort: this.effort } } : {}),
      ...(schema ? { text: { format: { type: "json_schema", name: "response", schema, strict: true } } }
        : format === "json" ? { text: { format: { type: "json_object" } } } : {}),
      ...(tools ? { tools: this._toOpenAIFunctions(tools).map(f => ({ type: "function", ...f, strict: false })), tool_choice: "auto" } : {}),
      ...this.extraBody,
    };
  }

  async _respond(args) {
    const data = await this._post(this.baseURL, this.responsesPath, this._headers(), this._responsesBody(args), { signal: args.signal });
    this._reportUsage(data.usage?.input_tokens, data.usage?.output_tokens, data.model);
    return data;
  }

  async complete(args) {
    if (this.api === "chat") return super.complete(args);
    const data  = await this._respond({ ...args, tools: undefined });
    const parts = (data.output || []).filter(item => item.type === "message").flatMap(item => item.content || []);
    const text  = parts.filter(part => part.type === "output_text").map(part => part.text).join("");
    return this._text(text, parts.some(part => part.type === "refusal") ? "refusal" : data.incomplete_details?.reason);
  }

  async functionCall(args) {
    if (this.api === "chat") return super.functionCall(args);
    const data = await this._respond({ ...args, format: undefined, schema: undefined });
    const call = (data.output || []).find(item => item.type === "function_call");
    return call ? this._intentFromCall(call.name, call.arguments, args.user) : this._unknown(args.user);
  }

  async *stream(args) {
    if (this.api === "chat") { yield* super.stream(args); return; }
    const body = { ...this._responsesBody({ ...args, tools: undefined }), stream: true };
    for await (const event of this._postStream(this.baseURL, this.responsesPath, this._headers(), body, { signal: args.signal })) {
      if (event.type === "response.output_text.delta") yield event.delta;
      else if (event.type === "error" || event.type === "response.failed") {
        throw new LLMError(`${this.constructor.name}: ${event.message || event.response?.error?.message || "stream failed"}`);
      } else if (event.type === "response.completed") {
        this._reportUsage(event.response?.usage?.input_tokens, event.response?.usage?.output_tokens, event.response?.model);
      }
    }
  }
}

// ── Microsoft Azure OpenAI ────────────────────────────────────────────────────

/**
 * Uses Azure's v1 API, which needs no dated api-version. Passing `apiVersion` selects the
 * older per-deployment Chat Completions route.
 */
class AzureOpenAIAdapter extends OpenAIAdapter {
  constructor(opts = {}) {
    const endpoint   = opts.endpoint   || env("AZURE_OPENAI_ENDPOINT");
    const deployment = opts.deployment || env("AZURE_OPENAI_DEPLOYMENT");
    if (!endpoint)   throw new LLMConfigError("AzureOpenAI requires endpoint");
    if (!deployment) throw new LLMConfigError("AzureOpenAI requires deployment");
    const legacy = opts.apiVersion;
    super({ ...opts, baseURL: endpoint, model: deployment }, {
      label: "AzureOpenAI", env: ["AZURE_OPENAI_API_KEY"],
      api: legacy ? "chat" : "responses",
      responsesPath: "/openai/v1/responses",
      path: legacy
        ? `/openai/deployments/${encodeURIComponent(deployment)}/chat/completions?api-version=${encodeURIComponent(legacy)}`
        : "/openai/v1/chat/completions",
    });
    this.endpoint   = endpoint;
    this.deployment = deployment;
    this.apiVersion = legacy || null;
    if (opts.model) this.modelName = opts.model;
  }

  _headers() { return { "api-key": this.apiKey }; }
}

// ── Perplexity ────────────────────────────────────────────────────────────────

/**
 * Uses the Agent API (Responses-shaped); Perplexity ended support for Sonar Chat Completions
 * in September 2026. Bare Sonar names are mapped to an effort level, as its docs advise.
 */
const SONAR_EFFORT = { "sonar": "fast", "sonar-pro": "fast" };

class PerplexityAdapter extends OpenAIAdapter {
  constructor(opts = {}) {
    const sonar = SONAR_EFFORT[opts.model];
    super({ ...opts, effort: opts.effort || sonar || (opts.model ? undefined : "fast") }, {
      label: "Perplexity", env: ["PERPLEXITY_API_KEY"], baseURL: "api.perplexity.ai", api: "responses", model: "agent",
    });
    this._effortOnly = Boolean(sonar) || !opts.model;
  }

  _responsesBody(args) {
    const { reasoning: _reasoning, store: _store, tool_choice: _choice, model, ...body } = super._responsesBody(args);
    return { ...(this._effortOnly ? {} : { model }), ...(this.effort ? { effort: this.effort } : {}), ...body };
  }
}

// ── OpenRouter ────────────────────────────────────────────────────────────────

class OpenRouterAdapter extends OpenAICompatibleAdapter {
  constructor(opts = {}) {
    super(opts, { label: "OpenRouter", env: ["OPENROUTER_API_KEY"], model: "openai/gpt-sol-latest", baseURL: "openrouter.ai", path: "/api/v1/chat/completions" });
    this.siteUrl  = opts.siteUrl  || "https://munesoft.dev";
    this.siteName = opts.siteName || "Munesoft Agent Framework";
  }
  _headers() { return { ...super._headers(), "HTTP-Referer": this.siteUrl, "X-OpenRouter-Title": this.siteName }; }
}

// ── Everyone else ─────────────────────────────────────────────────────────────

class MistralAdapter extends OpenAICompatibleAdapter {
  constructor(opts) { super(opts, { label: "Mistral", env: ["MISTRAL_API_KEY"], model: "mistral-large-4-0", baseURL: "api.mistral.ai" }); }
}
class GrokAdapter extends OpenAICompatibleAdapter {
  constructor(opts) { super(opts, { label: "xAI Grok", env: ["XAI_API_KEY"], model: "grok-4.7", baseURL: "api.x.ai" }); }
}
class DeepSeekAdapter extends OpenAICompatibleAdapter {
  constructor(opts) { super(opts, { label: "DeepSeek", env: ["DEEPSEEK_API_KEY"], model: "deepseek-flash", baseURL: "api.deepseek.com", path: "/chat/completions" }); }
}
class QwenAdapter extends OpenAICompatibleAdapter {
  constructor(opts) { super(opts, { label: "Qwen (DashScope)", env: ["DASHSCOPE_API_KEY"], model: "qwen3.7-plus", baseURL: "dashscope.aliyuncs.com", path: "/compatible-mode/v1/chat/completions" }); }
}
class HuggingFaceAdapter extends OpenAICompatibleAdapter {
  constructor(opts) { super(opts, { label: "HuggingFace", env: ["HUGGINGFACE_API_KEY", "HF_TOKEN"], model: "deepseek-ai/DeepSeek-V4.1-Flash", baseURL: "router.huggingface.co" }); }
}
class TogetherAdapter extends OpenAICompatibleAdapter {
  constructor(opts) { super(opts, { label: "Together AI", env: ["TOGETHER_API_KEY"], model: "deepseek-ai/DeepSeek-V4.1-Flash", baseURL: "api.together.ai" }); }
}
class GroqAdapter extends OpenAICompatibleAdapter {
  constructor(opts) { super(opts, { label: "Groq", env: ["GROQ_API_KEY"], model: "openai/gpt-oss-120b", baseURL: "api.groq.com", path: "/openai/v1/chat/completions" }); }
}
class FireworksAdapter extends OpenAICompatibleAdapter {
  constructor(opts) { super(opts, { label: "Fireworks", env: ["FIREWORKS_API_KEY"], model: "accounts/fireworks/models/glm-5p3", baseURL: "api.fireworks.ai", path: "/inference/v1/chat/completions" }); }
}
class AI21Adapter extends OpenAICompatibleAdapter {
  constructor(opts) { super(opts, { label: "AI21", env: ["AI21_API_KEY"], model: "jamba-large", baseURL: "api.ai21.com", path: "/studio/v1/chat/completions" }); }
}
class NovitaAdapter extends OpenAICompatibleAdapter {
  constructor(opts) { super(opts, { label: "Novita", env: ["NOVITA_API_KEY"], model: "deepseek/deepseek-v4.1-flash", baseURL: "api.novita.ai", path: "/openai/v1/chat/completions" }); }
}

/** Bring your own endpoint: vLLM, LM Studio, llama.cpp, LiteLLM, a gateway… */
class CustomOpenAIAdapter extends OpenAICompatibleAdapter {
  constructor(opts) { super(opts, { label: "openai-compatible", keyOptional: true }); }
}

module.exports = {
  env,
  OpenAICompatibleAdapter, CustomOpenAIAdapter,
  OpenAIAdapter, AzureOpenAIAdapter, PerplexityAdapter, OpenRouterAdapter,
  MistralAdapter, GrokAdapter, DeepSeekAdapter, QwenAdapter, HuggingFaceAdapter,
  TogetherAdapter, GroqAdapter, FireworksAdapter, AI21Adapter, NovitaAdapter,
};
