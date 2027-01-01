// Compiled, never run: fails the type check if the public types drift.
import { z } from "zod";
declare const process: { env: Record<string, string | undefined> };
import { createAgent, createLLM, defineTool, LLMError, MCPToolError, Orchestrator, checks, type Intent, type Tool } from "@munesoft/agent";
import { retryableTool, type IntegrationError } from "@munesoft/agent/integrations";

const greet = defineTool({
  name: "greet", description: "Greet someone",
  schema: z.object({ name: z.string(), times: z.number().default(1) }),
  handler: ({ name, times }) => { const n: number = times; return name.repeat(n); },
});
const plain: Tool = { name: "add", description: "Add", schema: { a: "number", b: "number?", mode: { type: "string", enum: ["x"] } }, handler: ({ a, b }) => a + b };
const fromJson = defineTool<{ id: string }>({ name: "find", description: "Find", jsonSchema: { type: "object", properties: { id: { type: "string" } } }, handler: ({ id }) => id.length });

const llm = createLLM("claude", { effort: "high", fallbacks: "default", onUsage: ({ inputTokens }) => inputTokens.toFixed() });
createLLM("openai", { api: "chat" });
createLLM("openai-compatible", { baseURL: "http://localhost:8000/v1", model: "m" });
createLLM("mistral", { maxRetries: 0 });
createLLM(process.env.PROVIDER as string, { apiKey: "k" });
// @ts-expect-error baseURL and model are required here
createLLM("openai-compatible", {});
// @ts-expect-error not an OpenAI API
createLLM("openai", { api: "soap" });

const agent = createAgent({ tools: [greet, plain, fromJson, retryableTool(plain)], llmProvider: llm, execution: { retries: 2 }, verify: { checks: [checks.notEmpty()] } });
export async function main(signal: AbortSignal, _error?: IntegrationError): Promise<Intent> {
  const response = await agent.run("hi", { signal });
  if (response.error instanceof LLMError && response.error.status === 429) response.error.retryable satisfies boolean;
  if (response.error instanceof MCPToolError) response.error.result;
  for await (const text of llm.stream({ user: "hi", signal })) text.trim();
  for await (const item of agent.streamEvents("hi")) if (item.type === "result") item.response.output;
  await new Orchestrator({ onConflict: "serialize" }).register("a", agent).parallel([{ agent: "a", input: "x", files: ["f"] }]);
  return llm.functionCall({ user: "hi", tools: [plain] });
}
