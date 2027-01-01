"use strict";

/** Providers with their own request shape: Claude, Gemini, Vertex, Bedrock, Cohere, ERNIE, Ollama. */

const { createHash, createHmac } = require("node:crypto");
const { BaseLLMAdapter, extractJSON, LLMError, LLMConfigError } = require("../base");
const { toJsonSchema } = require("../../schema/json-schema");
const { OpenAICompatibleAdapter, env } = require("./openai");

// ── Anthropic Claude ──────────────────────────────────────────────────────────

class ClaudeAdapter extends BaseLLMAdapter {
  constructor(opts = {}) {
    super({ ...opts, model: opts.model || "claude-opus-5-6", maxTokens: opts.maxTokens || 16000 });
    this.apiKey    = opts.apiKey  || env("ANTHROPIC_API_KEY");
    this.baseURL   = opts.baseURL || "api.anthropic.com";
    /** Optional server-side fallback on a safety refusal: "default" or [{ model }]. */
    this.fallbacks = opts.fallbacks || null;
    if (!this.apiKey) throw new LLMConfigError("Claude requires apiKey");
  }

  _headers() {
    return {
      "x-api-key": this.apiKey, "anthropic-version": "2023-06-01",
      ...(this.fallbacks ? { "anthropic-beta": "server-side-fallback-2026-07-01" } : {}),
    };
  }

  _body({ system, user, schema, tools }) {
    const outputConfig = {
      ...(this.effort ? { effort: this.effort } : {}),
      ...(schema ? { format: { type: "json_schema", schema } } : {}),
    };
    return {
      model: this.model, max_tokens: this.maxTokens,
      ...(system ? { system } : {}),
      messages: [{ role: "user", content: user }],
      ...(this.temperature === undefined ? {} : { temperature: this.temperature }),
      ...(Object.keys(outputConfig).length ? { output_config: outputConfig } : {}),
      ...(tools ? { tools: this._toClaudeTools(tools), tool_choice: { type: "auto" } } : {}),
      ...(this.fallbacks ? { fallbacks: this.fallbacks } : {}),
      ...this.extraBody,
    };
  }

  /** Stop reasons where the content must not be used. */
  _checkStop(reason, details) {
    if (reason !== "refusal" && reason !== "schema_enforcement_failed") return;
    const why = details?.explanation || details?.category;
    throw new LLMError(`ClaudeAdapter: stopped with "${reason}"${why ? ` - ${why}` : ""}`, { code: reason });
  }

  async _message(args) {
    const data = await this._post(this.baseURL, "/v1/messages", this._headers(), this._body(args), { signal: args.signal });
    this._reportUsage(data.usage?.input_tokens, data.usage?.output_tokens, data.model);
    this._checkStop(data.stop_reason, data.stop_details);
    return data;
  }

  async complete(args) {
    const data = await this._message({ ...args, tools: undefined });
    const text = this._text((data.content || []).filter(b => b.type === "text").map(b => b.text).join(""), data.stop_reason);
    return args.format === "json" ? extractJSON(text) : text;
  }

  async functionCall(args) {
    const data = await this._message({ ...args, schema: undefined, system: args.system || "Use the provided tools to complete the request." });
    const call = (data.content || []).find(b => b.type === "tool_use");
    // A call cut off by max_tokens can have incomplete input, so only run finished ones.
    if (call && data.stop_reason !== "tool_use") throw new LLMError(`ClaudeAdapter: tool call was cut off (${data.stop_reason})`, { code: data.stop_reason });
    return call ? this._intent(call.name, call.input, args.user) : this._unknown(args.user);
  }

  async *stream(args) {
    const body = { ...this._body({ ...args, tools: undefined }), stream: true };
    let inputTokens;
    for await (const event of this._postStream(this.baseURL, "/v1/messages", this._headers(), body, { signal: args.signal })) {
      if (event.type === "error") throw new LLMError(`ClaudeAdapter: ${event.error?.message || "stream failed"}`, { code: event.error?.type });
      if (event.type === "message_start") inputTokens = event.message?.usage?.input_tokens;
      if (event.type === "content_block_delta" && event.delta?.type === "text_delta") yield event.delta.text;
      if (event.type === "message_delta") {
        this._reportUsage(inputTokens, event.usage?.output_tokens);
        this._checkStop(event.delta?.stop_reason, event.delta?.stop_details);
      }
    }
  }
}

// ── Google Gemini ─────────────────────────────────────────────────────────────

class GeminiAdapter extends BaseLLMAdapter {
  constructor(opts = {}) {
    super({ ...opts, model: opts.model || "gemini-4-neon" });
    this.apiKey  = opts.apiKey  || env("GEMINI_API_KEY", "GOOGLE_API_KEY");
    this.baseURL = opts.baseURL || "generativelanguage.googleapis.com";
    if (!this.apiKey) throw new LLMConfigError("Gemini requires apiKey");
  }

  _path(method) { return `/v1beta/models/${this.model}:${method}`; }
  _headers()    { return { "x-goog-api-key": this.apiKey }; }

  _body({ system, user, format, schema, tools }) {
    const generationConfig = {
      ...(this.temperature === undefined ? {} : { temperature: this.temperature }),
      ...(this.maxTokens === undefined ? {} : { maxOutputTokens: this.maxTokens }),
      ...(format === "json" || schema ? { responseMimeType: "application/json" } : {}),
      ...(schema ? { responseJsonSchema: schema } : {}),
      ...(this.effort ? { thinkingConfig: { thinkingLevel: this.effort } } : {}),
    };
    return {
      contents: [{ role: "user", parts: [{ text: user }] }],
      ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
      ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
      ...(tools ? { tools: [{ functionDeclarations: this._toGeminiTools(tools) }] } : {}),
      ...this.extraBody,
    };
  }

  _read(data) {
    const candidate = data.candidates?.[0];
    return {
      parts: candidate?.content?.parts || [],
      reason: data.promptFeedback?.blockReason || candidate?.finishReason,
    };
  }

  _reportGemini(usage) {
    if (usage) this._reportUsage(usage.promptTokenCount, (usage.candidatesTokenCount || 0) + (usage.thoughtsTokenCount || 0));
  }

  async _generate(args) {
    const data = await this._post(this.baseURL, this._path("generateContent"), this._headers(), this._body(args), { signal: args.signal });
    this._reportGemini(data.usageMetadata);
    return this._read(data);
  }

  async complete(args) {
    const { parts, reason } = await this._generate({ ...args, tools: undefined });
    return this._text(parts.filter(p => p.text && !p.thought).map(p => p.text).join(""), reason);
  }

  async functionCall(args) {
    const { parts } = await this._generate({ ...args, format: undefined, schema: undefined });
    const call = parts.find(p => p.functionCall)?.functionCall;
    return call ? this._intent(call.name, call.args, args.user) : this._unknown(args.user);
  }

  async *stream(args) {
    let usage;
    const body = this._body({ ...args, tools: undefined });
    for await (const event of this._postStream(this.baseURL, this._path("streamGenerateContent") + "?alt=sse", this._headers(), body, { signal: args.signal })) {
      usage = event.usageMetadata || usage;
      for (const part of this._read(event).parts) if (part.text && !part.thought) yield part.text;
    }
    this._reportGemini(usage);
  }
}

// ── Google Vertex AI ──────────────────────────────────────────────────────────

class VertexAIAdapter extends GeminiAdapter {
  constructor(opts = {}) {
    const projectId = opts.projectId   || env("GOOGLE_CLOUD_PROJECT");
    const token     = opts.accessToken || env("GOOGLE_ACCESS_TOKEN");
    const location  = opts.location    || env("GOOGLE_CLOUD_LOCATION") || "global";
    if (!projectId) throw new LLMConfigError("VertexAI requires projectId");
    if (!token)     throw new LLMConfigError("VertexAI requires accessToken");
    const host = location === "global" ? "aiplatform.googleapis.com"
      : ["us", "eu"].includes(location) ? `aiplatform.${location}.rep.googleapis.com`
      : `${location}-aiplatform.googleapis.com`;
    super({ ...opts, apiKey: token, model: opts.model || "gemini-3.8-flash", baseURL: opts.baseURL || host });
    this.projectId = projectId;
    this.location  = location;
    this.token     = token;
  }

  _path(method) { return `/v1/projects/${this.projectId}/locations/${this.location}/publishers/google/models/${this.model}:${method}`; }
  _headers()    { return { Authorization: `Bearer ${this.token}` }; }
}

// ── AWS Bedrock ───────────────────────────────────────────────────────────────
// Any Bedrock model through the unified Converse API.

class BedrockAdapter extends BaseLLMAdapter {
  constructor(opts = {}) {
    super({ ...opts, model: opts.model || "global.anthropic.claude-opus-5-6" });
    this.region          = opts.region          || env("AWS_REGION", "AWS_DEFAULT_REGION") || "us-east-1";
    this.baseURL         = opts.baseURL         || `https://bedrock-runtime.${this.region}.amazonaws.com`;
    this.bearerToken     = opts.bearerToken     || env("AWS_BEARER_TOKEN_BEDROCK");
    this.accessKeyId     = opts.accessKeyId     || env("AWS_ACCESS_KEY_ID");
    this.secretAccessKey = opts.secretAccessKey || env("AWS_SECRET_ACCESS_KEY");
    this.sessionToken    = opts.sessionToken    || env("AWS_SESSION_TOKEN");
    if (!this.bearerToken) {
      if (!this.accessKeyId)     throw new LLMConfigError("Bedrock requires accessKeyId (or bearerToken)");
      if (!this.secretAccessKey) throw new LLMConfigError("Bedrock requires secretAccessKey (or bearerToken)");
    }
  }

  async _converse({ system, user, tools, signal }) {
    const inferenceConfig = {
      ...(this.maxTokens === undefined ? {} : { maxTokens: this.maxTokens }),
      ...(this.temperature === undefined ? {} : { temperature: this.temperature }),
    };
    const body = {
      ...(system ? { system: [{ text: system }] } : {}),
      messages: [{ role: "user", content: [{ text: user }] }],
      ...(Object.keys(inferenceConfig).length ? { inferenceConfig } : {}),
      ...(tools ? { toolConfig: { tools: tools.map(t => ({ toolSpec: { name: t.name, description: t.description, inputSchema: { json: toJsonSchema(t) } } })) } } : {}),
      ...this.extraBody,
    };
    const path     = `/model/${encodeURIComponent(this.model)}/converse`;
    const headers  = this.bearerToken ? { Authorization: `Bearer ${this.bearerToken}` } : await this._signAWS("POST", new URL(this.baseURL).host, path, body);
    const data     = await this._post(this.baseURL, path, headers, body, { signal });
    this._reportUsage(data.usage?.inputTokens, data.usage?.outputTokens);
    return { content: data.output?.message?.content || [], reason: data.stopReason };
  }

  async complete(args) {
    const { content, reason } = await this._converse({ ...args, tools: undefined });
    const text = this._text(content.filter(c => c.text).map(c => c.text).join(""), reason);
    return args.format === "json" ? extractJSON(text) : text;
  }

  async functionCall(args) {
    const { content, reason } = await this._converse(args);
    const call = content.find(c => c.toolUse)?.toolUse;
    if (call && reason !== "tool_use") throw new LLMError(`BedrockAdapter: tool call was cut off (${reason})`, { code: reason });
    return call ? this._intent(call.name, call.input, args.user) : this._unknown(args.user);
  }

  /** AWS Signature V4. `path` is the already-encoded request path. */
  async _signAWS(method, hostname, path, body, now = new Date()) {
    const sha  = value => createHash("sha256").update(value).digest("hex");
    const hmac = (key, value) => createHmac("sha256", key).update(value).digest();
    const date = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
    const day  = date.slice(0, 8);
    // SigV4 encodes each segment a second time for every service except S3. Without this,
    // model IDs containing ":" (such as "…-v2:0") fail with a signature mismatch.
    const canonicalPath = path.split("/").map(encodeURIComponent).join("/");
    const signed = {
      "content-type": "application/json", host: hostname, "x-amz-date": date,
      ...(this.sessionToken ? { "x-amz-security-token": this.sessionToken } : {}),
    };
    const signedHeaders = Object.keys(signed).join(";");
    const canonicalHeaders = Object.entries(signed).map(([k, v]) => `${k}:${v}\n`).join("");
    const canonicalRequest = [method, canonicalPath, "", canonicalHeaders, signedHeaders, sha(JSON.stringify(body))].join("\n");
    const scope = `${day}/${this.region}/bedrock/aws4_request`;
    const key = [day, this.region, "bedrock", "aws4_request"].reduce(hmac, `AWS4${this.secretAccessKey}`);
    const signature = hmac(key, ["AWS4-HMAC-SHA256", date, scope, sha(canonicalRequest)].join("\n")).toString("hex");
    return {
      Authorization: `AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
      "x-amz-date": date,
      ...(this.sessionToken ? { "x-amz-security-token": this.sessionToken } : {}),
    };
  }
}

// ── Cohere (v2 Chat) ──────────────────────────────────────────────────────────

class CohereAdapter extends BaseLLMAdapter {
  constructor(opts = {}) {
    super({ ...opts, model: opts.model || "command-a-plus-05-2026" });
    this.apiKey  = opts.apiKey  || env("COHERE_API_KEY", "CO_API_KEY");
    this.baseURL = opts.baseURL || "api.cohere.com";
    if (!this.apiKey) throw new LLMConfigError("Cohere requires apiKey");
  }

  async _chat({ system, user, format, schema, tools, signal }) {
    const body = {
      model: this.model,
      messages: [...(system ? [{ role: "system", content: system }] : []), { role: "user", content: user }],
      ...(this.temperature === undefined ? {} : { temperature: this.temperature }),
      ...(this.maxTokens === undefined ? {} : { max_tokens: this.maxTokens }),
      ...(schema ? { response_format: { type: "json_object", json_schema: schema } }
        : format === "json" ? { response_format: { type: "json_object" } } : {}),
      ...(tools ? { tools: this._toOpenAIFunctions(tools).map(f => ({ type: "function", function: f })) } : {}),
      ...this.extraBody,
    };
    const data = await this._post(this.baseURL, "/v2/chat", { Authorization: `Bearer ${this.apiKey}` }, body, { signal });
    this._reportUsage(data.usage?.tokens?.input_tokens, data.usage?.tokens?.output_tokens);
    return data;
  }

  async complete(args) {
    const data = await this._chat({ ...args, tools: undefined });
    return this._text((data.message?.content || []).filter(c => c.type === "text").map(c => c.text).join(""), data.finish_reason);
  }

  async functionCall(args) {
    const data = await this._chat({ ...args, format: undefined, schema: undefined });
    const call = data.message?.tool_calls?.[0]?.function;
    return call ? this._intentFromCall(call.name, call.arguments, args.user) : this._unknown(args.user);
  }
}

// ── Baidu ERNIE (Qianfan) ─────────────────────────────────────────────────────

/**
 * Qianfan v2 is OpenAI-compatible and needs only an API key. Passing a `secretKey` keeps
 * using the older key + secret OAuth route.
 */
class ERNIEAdapter extends OpenAICompatibleAdapter {
  constructor(opts = {}) {
    const secretKey = opts.secretKey || (opts.apiKey ? undefined : env("BAIDU_SECRET_KEY"));
    super(opts, {
      label: "ERNIE", env: secretKey ? ["BAIDU_API_KEY"] : ["QIANFAN_API_KEY", "BAIDU_API_KEY"],
      model: secretKey ? "ernie-4.0-8k" : "ernie-5.1",
      baseURL: "qianfan.baidubce.com", path: "/v2/chat/completions",
    });
    this.secretKey = secretKey;
    this._token    = null;
  }

  async _getToken(signal) {
    if (this._token && Date.now() < this._token.expiresAt) return this._token.value;
    const query = new URLSearchParams({ grant_type: "client_credentials", client_id: this.apiKey, client_secret: this.secretKey });
    const data = await this._post("aip.baidubce.com", `/oauth/2.0/token?${query}`, {}, undefined, { signal });
    if (!data.access_token) throw new LLMError("ERNIEAdapter: no access token returned");
    this._token = { value: data.access_token, expiresAt: Date.now() + (data.expires_in || 3600) * 900 };
    return this._token.value;
  }

  async _legacyChat({ system, user, tools, signal }) {
    const token = await this._getToken(signal);
    const body = {
      messages: [{ role: "user", content: user }],
      ...(system ? { system } : {}),
      ...(tools ? { functions: this._toOpenAIFunctions(tools) } : {}),
      ...(this.temperature === undefined ? {} : { temperature: this.temperature }),
      ...(this.maxTokens === undefined ? {} : { max_output_tokens: this.maxTokens }),
      ...this.extraBody,
    };
    const path = `/rpc/2.0/ai_custom/v1/wenxinworkshop/chat/${this.model}?access_token=${encodeURIComponent(token)}`;
    const data = await this._post("aip.baidubce.com", path, {}, body, { signal });
    // This API reports failures with HTTP 200 and an error_code.
    if (data.error_code) throw new LLMError(`ERNIEAdapter: ${data.error_msg || "request failed"} (${data.error_code})`, { code: String(data.error_code) });
    return data;
  }

  async complete(args) {
    if (!this.secretKey) return super.complete(args);
    return this._text((await this._legacyChat({ ...args, tools: undefined })).result);
  }

  async functionCall(args) {
    if (!this.secretKey) return super.functionCall(args);
    const call = (await this._legacyChat(args)).function_call;
    return call ? this._intentFromCall(call.name, call.arguments, args.user) : this._unknown(args.user);
  }

  async *stream(args) {
    if (!this.secretKey) yield* super.stream(args);
    else yield await this.complete(args);
  }
}

// ── Ollama (local) ────────────────────────────────────────────────────────────

class OllamaAdapter extends BaseLLMAdapter {
  constructor(opts = {}) {
    super({ requestTimeout: 300000, ...opts, model: opts.model || "qwen3" });
    // OLLAMA_HOST may be "host", "host:port" or a full URL.
    const raw = opts.baseURL || opts.host || env("OLLAMA_HOST") || "localhost";
    const url = new URL(/^https?:\/\//i.test(raw) ? raw : `http://${raw}`);
    if (opts.port) url.port = String(opts.port);
    else if (!url.port && !/^https?:\/\//i.test(raw)) url.port = "11434";
    // 0.0.0.0 is an address to listen on, not one to connect to.
    if (url.hostname === "0.0.0.0") url.hostname = "localhost";
    this.baseURL = url.href;
    this.host = url.hostname;
    this.port = Number(url.port) || (url.protocol === "https:" ? 443 : 80);
  }

  _body({ system, user, format, schema, tools }, stream) {
    const options = {
      ...(this.temperature === undefined ? {} : { temperature: this.temperature }),
      ...(this.maxTokens === undefined ? {} : { num_predict: this.maxTokens }),
    };
    return {
      model: this.model, stream,
      messages: [...(system ? [{ role: "system", content: system }] : []), { role: "user", content: user }],
      ...(Object.keys(options).length ? { options } : {}),
      ...(schema ? { format: schema } : format === "json" ? { format: "json" } : {}),
      ...(tools ? { tools: this._toOpenAIFunctions(tools).map(f => ({ type: "function", function: f })) } : {}),
      ...this.extraBody,
    };
  }

  async _chat(args) {
    const data = await this._post(this.baseURL, "/api/chat", {}, this._body(args, false), { signal: args.signal });
    this._reportUsage(data.prompt_eval_count, data.eval_count);
    return data;
  }

  async complete(args) {
    const data = await this._chat({ ...args, tools: undefined });
    return this._text(data.message?.content, data.done_reason);
  }

  async functionCall(args) {
    const data = await this._chat({ ...args, format: undefined, schema: undefined });
    const call = data.message?.tool_calls?.[0]?.function;
    return call ? this._intentFromCall(call.name, call.arguments, args.user) : this._unknown(args.user);
  }

  async *stream(args) {
    for await (const event of this._postStream(this.baseURL, "/api/chat", {}, this._body({ ...args, tools: undefined }, true), { signal: args.signal, ndjson: true })) {
      if (event.error) throw new LLMError(`OllamaAdapter: ${event.error}`);
      if (event.message?.content) yield event.message.content;
      if (event.done) this._reportUsage(event.prompt_eval_count, event.eval_count);
    }
  }
}

module.exports = { ClaudeAdapter, GeminiAdapter, VertexAIAdapter, BedrockAdapter, CohereAdapter, ERNIEAdapter, OllamaAdapter };
