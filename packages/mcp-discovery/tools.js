"use strict";

/** Shared MCP client helpers, used by MCPDiscovery and MCPBridge. */

const { jsonSchemaToToolSchema } = require("../schema");

/** The server ran the tool and reported a failure (`isError: true`). */
class MCPToolError extends Error {
  constructor(message, result) { super(message); this.name = "MCPToolError"; this.result = result; }
}

/** List every tool a server offers, following pagination cursors. */
async function listAllTools(client) {
  const tools = [];
  const seen = new Set();
  let cursor;
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined);
    tools.push(...(page?.tools || []));
    cursor = page?.nextCursor;
    if (seen.has(cursor)) break; // a server repeating a cursor would loop forever
    seen.add(cursor);
  } while (cursor);
  return tools;
}

/** Unwrap a tool result: structured content first, then JSON or plain text, else as-is. */
function decodeResult(result) {
  const content = result?.content;
  const text = Array.isArray(content) && content.length && content.every(item => typeof item.text === "string")
    ? content.map(item => item.text).join("\n") : null;
  if (result?.isError) throw new MCPToolError(text || "MCP tool reported an error", result);
  if (result?.structuredContent !== undefined) return result.structuredContent;
  if (text === null) return result;
  try { return JSON.parse(text); } catch { return text; }
}

/** Describe a remote MCP tool as a local tool definition. */
function toLocalTool(client, definition, { name = definition.name, tags = ["mcp"] } = {}) {
  const inputSchema = definition.inputSchema || { type: "object", properties: {} };
  return {
    name,
    description: definition.description || definition.title || definition.name,
    schema: jsonSchemaToToolSchema(inputSchema),
    inputSchema,
    options: { tags },
    handler: async (args, context) => decodeResult(
      await client.callTool({ name: definition.name, arguments: args }, undefined, context?.signal ? { signal: context.signal } : undefined)
    ),
  };
}

module.exports = { MCPToolError, listAllTools, decodeResult, toLocalTool };
