"use strict";

const { randomUUID } = require("node:crypto");

/**
 * Run an agent and yield its lifecycle events, then the final response. Only this run's
 * events are yielded, even when agents share an EventBus. Leaving the loop early aborts
 * the run.
 */
async function* streamAgent(agent, input, context = {}) {
  if (!agent?.events?.on || typeof agent.run !== "function") throw new StreamError("streamAgent requires an Agent");
  const sessionId = context.sessionId || `sess_${randomUUID()}`;
  const stop      = new AbortController();
  const signal    = context.signal ? AbortSignal.any([context.signal, stop.signal]) : stop.signal;

  const queue = [];
  let wake = null;
  let finished = false;
  const notify = () => { if (wake) { wake(); wake = null; } };
  const push = value => { queue.push(value); notify(); };
  const detach = agent.events.on("*", event => {
    // Events without a sessionId are custom ones emitted by tools or plugins.
    if (event.sessionId === undefined || event.sessionId === sessionId) push({ type: "event", event: event.event, data: event });
  });
  Promise.resolve(agent.run(input, { ...context, sessionId, signal })).then(
    response => push({ type: "result", response }),
    error => push({ type: "error", error })
  ).finally(() => { finished = true; notify(); });

  try {
    while (!finished || queue.length) {
      if (!queue.length) await new Promise(resolve => { wake = resolve; });
      while (queue.length) yield queue.shift();
    }
  } finally {
    detach();
    if (!finished) stop.abort();
  }
}

async function collectStream(iterable) { const items = []; for await (const item of iterable) items.push(item); return items; }
class StreamError extends Error { constructor(message) { super(message); this.name = "StreamError"; } }
module.exports = { streamAgent, collectStream, StreamError };
