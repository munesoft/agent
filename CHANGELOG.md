# Changelog

## 4.0.0 — 2027-01-01

### Breaking

- Requires Node.js 22 or newer.
- New default models for nearly every provider. Several old defaults are retired; OpenAI shuts down `gpt-4o` on 14 January 2027.
- OpenAI and Azure use the Responses API by default (`api: "chat"` or, on Azure, `apiVersion` select the older routes). Perplexity uses its Agent API, Cohere its v2 API, ERNIE the Qianfan v2 API, and Hugging Face its router.
- `temperature` and `maxTokens` are sent only when set. The default request timeout is 120 seconds, 300 for Ollama.
- Agent-level `execution` options (`timeout`, `retries`, …) now apply to tools that don't set their own.
- `Orchestrator.parallel()` rejects tasks that declare the same `files`, or runs them in turn with `onConflict: "serialize"`.
- A failed handoff, an MCP result with `isError`, and a non-2xx reply to a webhook bridge are now errors.
- `agent.stream()` now also publishes bus events and honours `onError()`, like `run()`.

### Added

- `stream()`, `schema` (structured output), `effort`, `signal`, `onUsage`, `headers` and `extraBody` on LLM adapters.
- `createLLM("openai-compatible", { baseURL, model })` for vLLM, LM Studio, gateways and similar.
- Automatic retries for rate limits, 5xx and network errors, honouring `Retry-After`. `LLMError` has `status`, `code`, `retryable` and `cause`.
- Claude: opt-in server-side `fallbacks`; refusals are reported as errors. Bedrock: API-key (`bearerToken`) authentication.
- `defineTool()` accepts Standard Schema validators, and sends Zod 4 schemas to the model.
- Cancelling a run through `context.signal` also cancels the model request.

### Fixed

- `import { createAgent } from "@munesoft/agent"` was `undefined`; every export now works as an ES module import.
- `redact()` missed current OpenAI, Anthropic, GitHub, npm, AWS, Google, Hugging Face, Groq, xAI, GitLab and Slack key formats, and masked timestamps as card numbers.
- Optional (`"string?"`), `"any"` and `enum` fields reached the model as invalid or incomplete schemas.
- Bedrock requests for model IDs containing `:` had an invalid signature.
- The Gemini API key was sent in the URL; it is now a header.
- MCP: plain-text results crashed `MCPBridge`; nested schemas, structured content and further pages of tools were dropped.
- n8n, Make, Flowise and AAIF bridges dropped the port, query string and `http` scheme from URLs.
- Concurrent runs could share a session ID, and `streamAgent()` mixed their events.
- `safeParallel()` returned deferred tasks out of order, and calls sharing a coordinator could claim the same file.
- `OLLAMA_HOST` values with a port or scheme were mishandled.
- `UnknownIntentError` now says why the model could not help, instead of hiding the failure.
- `ModelRouter.stream()` falls back to the next route; `EventBus({ maxHistory: 0 })` keeps nothing; integer arrays pass validation.
