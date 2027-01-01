"use strict";

const { MCPToolError, listAllTools, toLocalTool } = require("./tools");

class MCPDiscovery {
  constructor(opts = {}) { this.servers = new Map(); this.prefix = opts.prefix ?? true; }

  add(name, client, opts = {}) {
    if (!name || !client?.listTools || !client?.callTool) throw new MCPDiscoveryError("MCP server requires name, listTools, and callTool");
    this.servers.set(name, { client, prefix: opts.prefix ?? this.prefix });
    return this;
  }

  remove(name) { return this.servers.delete(name); }
  list() { return [...this.servers.keys()]; }

  async discover(registry, opts = {}) {
    const imported = [];
    for (const [serverName, { client, prefix }] of this.servers) {
      for (const definition of await listAllTools(client)) {
        if (opts.filter && !opts.filter(definition, serverName)) continue;
        const name = prefix ? `${serverName}__${definition.name}` : definition.name;
        if (registry.has(name)) continue;
        registry.register(toLocalTool(client, definition, { name, tags: ["mcp", `mcp:${serverName}`] }));
        imported.push({ server: serverName, source: definition.name, name });
      }
    }
    return imported;
  }
}

class MCPDiscoveryError extends Error { constructor(message) { super(message); this.name = "MCPDiscoveryError"; } }

module.exports = { MCPDiscovery, MCPDiscoveryError, MCPToolError };
