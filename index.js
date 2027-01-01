"use strict";

/**
 * @munesoft/agent
 * Main entry point — exports all modules.
 * Opt-in munesoft-stack adapters live at "@munesoft/agent/integrations".
 *
 * Keep `module.exports` a plain list of names: `{ name: value }` pairs or spreads hide
 * exports from Node's CommonJS lexer and break `import { name } from "@munesoft/agent"`.
 */

// Core
const { createAgent, Agent, AgentResponse }                              = require("./packages/core");
const { ExecutionEngine, ExecutionResult, ExecutionTimeoutError, ExecutionError, AbortedError, CircuitOpenError } = require("./packages/core/execution");

// Modules
const { IntentParser, IntentParseError }                                 = require("./packages/intent");
const { ToolRegistry, ToolRegistryError }                                = require("./packages/tools");
const { ActionRouter, RouterError, ToolNotFoundError, SchemaValidationError, UnresolvableIntentError, AmbiguousIntentError } = require("./packages/router");
const { MemoryLayer, InMemoryAdapter, FileAdapter, MemoryError }         = require("./packages/memory");
const { Guardrails, GuardrailError, BlockedActionError, UnknownIntentError, LowConfidenceError, OutputValidationError, RateLimitError, redact } = require("./packages/guardrails");
const { EventBus, globalBus }                                            = require("./packages/events");

// Verification + auto-repair
const { Verifier, VerificationReport, checks, VerifyError }              = require("./packages/verify");

// Session memory (searchable episodic history)
const { SessionStore, SessionStoreError, tokenize,
        attachRecorder, recordRun,
        makeRecallTool, createHistoryResearchAgent, CodingHistoryAdapter }         = require("./packages/session/exports");

// File-safe multi-agent coordination
const { FileCoordinator, FileConflictError, safeParallel, researchThenEdit } = require("./packages/coordination");

// LLM — universal adapter (providers + framework bridges)
const {
  createLLM, createBridge, listProviders, listBridges, BaseLLMAdapter, LLMError, LLMConfigError,
  OpenAICompatibleAdapter, CustomOpenAIAdapter, OpenAIAdapter, ClaudeAdapter, GeminiAdapter,
  VertexAIAdapter, AzureOpenAIAdapter, BedrockAdapter, MistralAdapter, CohereAdapter, GrokAdapter,
  PerplexityAdapter, DeepSeekAdapter, QwenAdapter, ERNIEAdapter, HuggingFaceAdapter, OllamaAdapter,
  TogetherAdapter, GroqAdapter, FireworksAdapter, OpenRouterAdapter, AI21Adapter, NovitaAdapter,
  LangChainBridge, LangGraphBridge, CrewAIBridge, AutoGenBridge, OpenAIAgentsBridge, SwarmBridge,
  LlamaIndexBridge, SemanticKernelBridge, HaystackBridge, MCPBridge, N8NBridge, ZapierBridge,
  MakeBridge, SmolAgentsBridge, AgnoBridge, MetaGPTBridge, FlowiseBridge, SuperAGIBridge,
  AAIFBridge, OpenDevinBridge, AgentGPTBridge, DustBridge,
} = require("./packages/llm");

// Approval, durable workflows, model routing, tracing, streaming, schemas, MCP, plugins
const {
  ApprovalPolicy, ApprovalPolicyError, ApprovalDeniedError, MemoryCheckpointStore,
  FileCheckpointStore, runDurable, DurableWorkflowError, ModelRouter, ModelRouterError,
  TraceCollector, Evaluator, TraceError, EvaluationError, streamAgent, collectStream, StreamError,
  defineTool, validateJsonSchema, jsonSchemaToToolSchema, SchemaDefinitionError,
  ToolInputValidationError, MCPDiscovery, MCPDiscoveryError, MCPToolError, PluginRegistry,
  PluginError,
} = require("./packages/power");

// Orchestration
const { Orchestrator, PipelineResult, ParallelResult, OrchestratorError } = require("./packages/orchestrator");

// Workflow
const { WorkflowBuilder, Workflow, WorkflowResult, WorkflowError, NODE_TYPES } = require("./packages/workflow");

module.exports = {
  // ── Core ──────────────────────────────────────────────────────────────────
  createAgent, Agent, AgentResponse,
  ExecutionEngine, ExecutionResult, ExecutionTimeoutError, ExecutionError, AbortedError, CircuitOpenError,

  // ── Modules ───────────────────────────────────────────────────────────────
  IntentParser, IntentParseError,
  ToolRegistry, ToolRegistryError,
  ActionRouter, RouterError, ToolNotFoundError, SchemaValidationError, UnresolvableIntentError, AmbiguousIntentError,
  MemoryLayer, InMemoryAdapter, FileAdapter, MemoryError,
  Guardrails, GuardrailError, BlockedActionError, UnknownIntentError, LowConfidenceError, OutputValidationError, RateLimitError, redact,
  EventBus, globalBus,

  // ── Verification + auto-repair ──────────────────────────────────────────────
  Verifier, VerificationReport, checks, VerifyError,

  // ── Session memory ──────────────────────────────────────────────────────────
  SessionStore, SessionStoreError, tokenize,
  attachRecorder, recordRun,
  makeRecallTool, createHistoryResearchAgent, CodingHistoryAdapter,

  // ── File-safe coordination ──────────────────────────────────────────────────
  FileCoordinator, FileConflictError, safeParallel, researchThenEdit,

  // ── Orchestration ─────────────────────────────────────────────────────────
  Orchestrator, PipelineResult, ParallelResult, OrchestratorError,

  // ── Workflow ──────────────────────────────────────────────────────────────
  WorkflowBuilder, Workflow, WorkflowResult, WorkflowError, NODE_TYPES,

  // ── LLM — factories, providers and framework bridges ────────────────────────
  createLLM, createBridge, listProviders, listBridges, BaseLLMAdapter, LLMError, LLMConfigError,
  OpenAICompatibleAdapter, CustomOpenAIAdapter, OpenAIAdapter, ClaudeAdapter, GeminiAdapter,
  VertexAIAdapter, AzureOpenAIAdapter, BedrockAdapter, MistralAdapter, CohereAdapter, GrokAdapter,
  PerplexityAdapter, DeepSeekAdapter, QwenAdapter, ERNIEAdapter, HuggingFaceAdapter, OllamaAdapter,
  TogetherAdapter, GroqAdapter, FireworksAdapter, OpenRouterAdapter, AI21Adapter, NovitaAdapter,
  LangChainBridge, LangGraphBridge, CrewAIBridge, AutoGenBridge, OpenAIAgentsBridge, SwarmBridge,
  LlamaIndexBridge, SemanticKernelBridge, HaystackBridge, MCPBridge, N8NBridge, ZapierBridge,
  MakeBridge, SmolAgentsBridge, AgnoBridge, MetaGPTBridge, FlowiseBridge, SuperAGIBridge,
  AAIFBridge, OpenDevinBridge, AgentGPTBridge, DustBridge,

  // ── Power features ────────────────────────────────────────────────────────
  ApprovalPolicy, ApprovalPolicyError, ApprovalDeniedError, MemoryCheckpointStore,
  FileCheckpointStore, runDurable, DurableWorkflowError, ModelRouter, ModelRouterError,
  TraceCollector, Evaluator, TraceError, EvaluationError, streamAgent, collectStream, StreamError,
  defineTool, validateJsonSchema, jsonSchemaToToolSchema, SchemaDefinitionError,
  ToolInputValidationError, MCPDiscovery, MCPDiscoveryError, MCPToolError, PluginRegistry,
  PluginError,
};
