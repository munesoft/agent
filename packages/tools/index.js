"use strict";

class ToolRegistry {
  constructor() { this._tools = new Map(); }

  register(tool) {
    this._validate(tool);
    if (this._tools.has(tool.name)) throw new ToolRegistryError(`Tool "${tool.name}" already registered`);
    this._tools.set(tool.name, {
      name: tool.name, description: tool.description,
      schema: tool.schema || {}, inputSchema: tool.inputSchema, handler: tool.handler,
      ...normalizeOptions(tool),
      registeredAt: new Date().toISOString(),
    });
    return this;
  }

  override(tool) {
    this._validate(tool);
    const previous = this._tools.get(tool.name) || {};
    // A new shorthand schema must not be shadowed by the old tool's full JSON Schema.
    const inputSchema = tool.inputSchema || (tool.schema ? undefined : previous.inputSchema);
    this._tools.set(tool.name, { ...previous, ...tool, inputSchema, ...normalizeOptions(tool) });
    return this;
  }

  unregister(name) {
    if (!this._tools.has(name)) throw new ToolRegistryError(`Tool "${name}" not found`);
    this._tools.delete(name);
    return this;
  }

  get(name)  { return this._tools.get(name) || null; }
  has(name)  { return this._tools.has(name); }
  list() {
    return Array.from(this._tools.values()).map(({ name, description, schema, inputSchema, options, aliases }) => ({
      name, description, schema, ...(inputSchema ? { inputSchema } : {}), tags: options.tags, aliases: aliases || [],
    }));
  }
  getByTag(tag) { return this.list().filter(t => t.tags.includes(tag)); }

  _validate(tool) {
    if (!tool?.name)                   throw new ToolRegistryError("Tool needs a name");
    if (!tool.description)             throw new ToolRegistryError(`Tool "${tool.name}" needs a description`);
    if (typeof tool.handler !== "function") throw new ToolRegistryError(`Tool "${tool.name}" needs a handler`);
  }
}

/** Keep every option the tool set; unset ones fall back to the agent's `execution` defaults. */
function normalizeOptions(tool) {
  const aliases = tool.aliases || tool.options?.aliases || [];
  return { aliases, options: { ...tool.options, tags: tool.options?.tags || [], aliases } };
}

class ToolRegistryError extends Error { constructor(m) { super(m); this.name = "ToolRegistryError"; } }

module.exports = { ToolRegistry, ToolRegistryError };
