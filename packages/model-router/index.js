"use strict";

const { BaseLLMAdapter, LLMError } = require("../llm/base");

class ModelRouter extends BaseLLMAdapter {
  constructor(opts = {}) {
    super(opts);
    this.routes = [];
    this.maxFailures = opts.maxFailures ?? 2;
    this.cooldown = opts.cooldown ?? 30000;
    this._health = new Map();
    for (const route of opts.routes || []) this.add(route);
    if (opts.fallback) this.add({ name: "fallback", adapter: opts.fallback, priority: -Infinity });
  }
  add(route) {
    if (!route?.adapter) throw new ModelRouterError("Route requires an adapter");
    this.routes.push({ name: route.name || route.adapter.constructor?.name || "model", priority: route.priority ?? 0, when: route.when || null, adapter: route.adapter });
    this.routes.sort((a, b) => b.priority - a.priority);
    return this;
  }
  list() { return this.routes.map(route => ({ name: route.name, healthy: this._healthy(route.name), priority: route.priority })); }
  async complete(args) { return this._call("complete", args); }
  async functionCall(args) { return this._call("functionCall", args); }
  /** Falls back to the next route until the first text arrives; after that an error is final. */
  async *stream(args) {
    const errors = [];
    for (const route of this._candidates(args)) {
      let started = false;
      try {
        if (typeof route.adapter.stream === "function") {
          for await (const chunk of route.adapter.stream(args)) { started = true; yield chunk; }
        } else yield await route.adapter.complete(args);
        this._health.delete(route.name);
        return;
      } catch (error) {
        if (args?.signal?.aborted) throw error;
        this._fail(route, error, errors);
        if (started) throw error;
      }
    }
    throw this._exhausted(errors);
  }
  async _call(method, args) {
    const errors = [];
    for (const route of this._candidates(args)) {
      if (typeof route.adapter[method] !== "function") continue;
      try {
        const result = await route.adapter[method](args);
        this._health.delete(route.name);
        return result;
      } catch (error) {
        if (args?.signal?.aborted) throw error; // cancelled by the caller, not a route failure
        this._fail(route, error, errors);
      }
    }
    throw this._exhausted(errors);
  }
  _fail(route, error, errors) {
    errors.push({ route: route.name, error });
    const health = this._health.get(route.name) || { failures: 0, openedAt: 0 };
    health.failures++;
    if (health.failures >= this.maxFailures) health.openedAt = Date.now();
    this._health.set(route.name, health);
  }
  _exhausted(errors) {
    const message = errors.map(item => item.route + ": " + item.error.message).join("; ") || "no route matched";
    return new LLMError("All model routes failed - " + message, { cause: errors.at(-1)?.error });
  }
  _candidates(args) { return this.routes.filter(route => this._healthy(route.name) && (!route.when || route.when(args))); }
  _healthy(name) {
    const health = this._health.get(name);
    if (!health?.openedAt) return true;
    if (Date.now() - health.openedAt >= this.cooldown) { this._health.delete(name); return true; }
    return false;
  }
}

class ModelRouterError extends Error { constructor(message) { super(message); this.name = "ModelRouterError"; } }
module.exports = { ModelRouter, ModelRouterError };
