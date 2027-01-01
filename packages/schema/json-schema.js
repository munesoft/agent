"use strict";

/**
 * Turn a tool definition into the JSON Schema that model providers, MCP and framework
 * bridges expect. A tool's own `inputSchema` (set by defineTool and MCP imports) wins, so
 * nested objects reach the model intact; otherwise the shorthand `schema` map is converted.
 */
function toJsonSchema(tool) {
  if (tool?.inputSchema) return { type: "object", properties: {}, ...tool.inputSchema };
  const properties = {}, required = [];
  for (const [name, definition] of Object.entries(tool?.schema || {})) {
    const field = normalizeField(definition);
    properties[name] = fieldToJsonSchema(name, field);
    if (field.required) required.push(name);
  }
  return { type: "object", properties, required };
}

/** Expand the `"string"` / `"string?"` shorthand into a full field definition. */
function normalizeField(definition) {
  if (typeof definition === "string") {
    const optional = definition.endsWith("?");
    return { type: optional ? definition.slice(0, -1) : definition, required: !optional };
  }
  return { required: true, ...definition };
}

function fieldToJsonSchema(name, field) {
  const out = { description: field.description || name };
  if (field.type && field.type !== "any") out.type = field.type;
  else if (!field.type) out.type = "string";
  if (field.type === "array") out.items = field.items && field.items !== "any" ? { type: field.items } : {};
  if (field.enum) out.enum = field.enum;
  if (field.default !== undefined) out.default = field.default;
  if (field.min !== undefined) out.minimum = field.min;
  if (field.max !== undefined) out.maximum = field.max;
  if (field.minLength !== undefined) out.minLength = field.minLength;
  if (field.maxLength !== undefined) out.maxLength = field.maxLength;
  if (field.pattern) out.pattern = field.pattern instanceof RegExp ? field.pattern.source : field.pattern;
  return out;
}

/** Does `value` have this JSON Schema type? Accepts a list such as ["string", "null"]. */
function matchesType(type, value) {
  if (!type || type === "any") return true;
  if (Array.isArray(type)) return type.some(option => matchesType(option, value));
  if (type === "array") return Array.isArray(value);
  if (type === "integer") return Number.isInteger(value);
  if (type === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
  if (type === "null") return value === null;
  return typeof value === type;
}

module.exports = { toJsonSchema, normalizeField, matchesType };
