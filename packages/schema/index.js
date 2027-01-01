"use strict";

const { matchesType } = require("./json-schema");

/**
 * Define a tool whose input is validated before the handler runs. Accepts the shorthand
 * field map, a JSON Schema, or a validator object (Zod or any Standard Schema library).
 */
function defineTool(config) {
  if (!config?.name || typeof config.handler !== "function") throw new SchemaDefinitionError("defineTool requires name and handler");
  const validator   = findValidator(config);
  const strict      = config.jsonSchema || (!validator && config.schema?.type === "object" ? config.schema : null);
  const inputSchema = strict || (validator ? exportJsonSchema(validator) : null);
  if (validator && !inputSchema) {
    process.emitWarning(`Tool "${config.name}": this schema library cannot export JSON Schema, so models will not see the tool's parameters. Pass \`jsonSchema\` as well.`, "MunesoftAgentWarning");
  }
  return {
    ...config,
    schema: inputSchema ? jsonSchemaToToolSchema(inputSchema) : (validator ? {} : config.schema || {}),
    ...(inputSchema ? { inputSchema } : {}),
    handler: async (args, context) => {
      if (strict) {
        const result = validateJsonSchema(strict, args);
        if (!result.valid) throw new ToolInputValidationError(result.errors.join("; "));
      }
      return config.handler(validator ? await validate(validator, args) : args, context);
    },
  };
}

function findValidator({ zod, schema }) {
  if (zod) return zod;
  return typeof schema?.safeParse === "function" || typeof schema?.["~standard"]?.validate === "function" ? schema : null;
}

async function validate(validator, args) {
  const standard = validator["~standard"];
  if (typeof standard?.validate === "function") {
    const result = await standard.validate(args);
    if (!result.issues) return result.value;
    throw new ToolInputValidationError(result.issues.map(formatIssue).join("; "));
  }
  const result = typeof validator.safeParseAsync === "function" ? await validator.safeParseAsync(args) : validator.safeParse(args);
  if (!result.success) throw new ToolInputValidationError(result.error?.message || "Schema validation failed");
  return result.data;
}

function formatIssue(issue) {
  const path = (issue.path || []).map(part => (part !== null && typeof part === "object" ? part.key : part)).join(".");
  return path ? `${path}: ${issue.message}` : issue.message;
}

/** Ask the validator for the JSON Schema of its *input*, so fields with defaults stay optional. */
function exportJsonSchema(validator) {
  let schema = null;
  try {
    if (typeof validator["~standard"]?.jsonSchema?.input === "function") schema = validator["~standard"].jsonSchema.input({ target: "draft-2020-12" });
    else if (typeof validator.toJSONSchema === "function") schema = validator.toJSONSchema({ io: "input" });
  } catch { return null; } // some types (dates, transforms) have no JSON Schema form
  if (schema?.type !== "object") return null;
  const { $schema: _dialect, ...rest } = schema;
  return rest;
}

function jsonSchemaToToolSchema(schema) {
  const required = new Set(schema.required || []);
  return Object.fromEntries(Object.entries(schema.properties || {}).map(([name, field]) => [name, {
    type: field.type || "any", required: required.has(name), description: field.description,
    default: field.default, enum: field.enum, min: field.minimum, max: field.maximum,
    minLength: field.minLength, maxLength: field.maxLength, pattern: field.pattern,
    items: typeof field.items?.type === "string" ? field.items.type : undefined,
  }]));
}

function validateJsonSchema(schema, value, path = "$", errors = []) {
  if (!matchesType(schema.type, value)) errors.push(path + " must be " + [].concat(schema.type).join(" or "));
  if (schema.enum && !schema.enum.includes(value)) errors.push(path + " must be one of " + schema.enum.join(", "));
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const key of schema.required || []) if (value[key] === undefined) errors.push(path + "." + key + " is required");
    for (const [key, child] of Object.entries(schema.properties || {})) if (value[key] !== undefined) validateJsonSchema(child, value[key], path + "." + key, errors);
    if (schema.additionalProperties === false) for (const key of Object.keys(value)) if (!schema.properties?.[key]) errors.push(path + "." + key + " is not allowed");
  }
  if (Array.isArray(value) && schema.items) value.forEach((item, index) => validateJsonSchema(schema.items, item, path + "[" + index + "]", errors));
  if (typeof value === "string") {
    if (schema.minLength != null && value.length < schema.minLength) errors.push(path + " is too short");
    if (schema.maxLength != null && value.length > schema.maxLength) errors.push(path + " is too long");
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push(path + " does not match pattern");
  }
  if (typeof value === "number") {
    if (schema.minimum != null && value < schema.minimum) errors.push(path + " must be >= " + schema.minimum);
    if (schema.maximum != null && value > schema.maximum) errors.push(path + " must be <= " + schema.maximum);
  }
  return { valid: errors.length === 0, errors };
}
class SchemaDefinitionError extends Error { constructor(message) { super(message); this.name = "SchemaDefinitionError"; } }
class ToolInputValidationError extends SchemaDefinitionError { constructor(message) { super(message); this.name = "ToolInputValidationError"; } }
module.exports = { defineTool, validateJsonSchema, jsonSchemaToToolSchema, SchemaDefinitionError, ToolInputValidationError };
