"use strict";
const http = require("node:http");

/**
 * Local stand-in for a provider API. Each queued reply is an object (sent as JSON),
 * `{ status, headers, body }`, `{ stream: [chunk, …] }`, or `{ hang: true }`.
 */
async function mockServer(...replies) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", chunk => { raw += chunk; });
    req.on("end", async () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : undefined });
      const reply = replies.length > 1 ? replies.shift() : replies[0];
      if (reply.hang) return;
      if (reply.stream) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        for (const chunk of reply.stream) { res.write(chunk); await new Promise(r => setTimeout(r, reply.every || 1)); }
        return res.end();
      }
      const { status = 200, headers = {}, body = reply } = reply.body === undefined ? { body: reply } : reply;
      res.writeHead(status, { "Content-Type": "application/json", ...headers });
      res.end(typeof body === "string" ? body : JSON.stringify(body));
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`, requests,
    close: () => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); },
  };
}

const sse = (...events) => events.map(event => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`);

module.exports = { mockServer, sse };
