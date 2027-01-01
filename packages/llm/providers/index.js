"use strict";

/** Every LLM provider adapter. Shared request logic lives in ./openai and ./native. */

const { ClaudeAdapter, GeminiAdapter, VertexAIAdapter, BedrockAdapter, CohereAdapter, ERNIEAdapter, OllamaAdapter } = require("./native");
const {
  OpenAICompatibleAdapter, CustomOpenAIAdapter,
  OpenAIAdapter, AzureOpenAIAdapter, PerplexityAdapter, OpenRouterAdapter,
  MistralAdapter, GrokAdapter, DeepSeekAdapter, QwenAdapter, HuggingFaceAdapter,
  TogetherAdapter, GroqAdapter, FireworksAdapter, AI21Adapter, NovitaAdapter,
} = require("./openai");

module.exports = {
  OpenAICompatibleAdapter, CustomOpenAIAdapter,
  OpenAIAdapter, ClaudeAdapter, GeminiAdapter, VertexAIAdapter,
  AzureOpenAIAdapter, BedrockAdapter, MistralAdapter, CohereAdapter,
  GrokAdapter, PerplexityAdapter, DeepSeekAdapter, QwenAdapter, ERNIEAdapter,
  HuggingFaceAdapter, OllamaAdapter, TogetherAdapter, GroqAdapter,
  FireworksAdapter, OpenRouterAdapter, AI21Adapter, NovitaAdapter,
};
