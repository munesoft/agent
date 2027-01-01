"use strict";

/**
 * @munesoft/agent — shared HTTP layer (built on Node's native fetch).
 * One place for URL joining, timeouts, cancellation, retries and streaming, used by
 * every provider adapter and every bridge that talks to a remote endpoint.
 */

const { LLMError } = require("./errors");

const RETRYABLE_STATUS = new Set([408, 409, 429, 500, 502, 503, 504, 529]);
const MAX_RETRY_WAIT = 30000;

/**
 * Join a base ("api.x.com", "http://localhost:1234/v1") and a request path, dropping any
 * overlap so "https://x.com/openai/v1" + "/v1/chat" gives "https://x.com/openai/v1/chat".
 */
function joinURL(base, requestPath) {
  const url = new URL(/^https?:\/\//i.test(base) ? base : "https://" + base);
  const [pathname, query] = splitOnce(requestPath, "?");
  const left = url.pathname.split("/").filter(Boolean);
  const right = pathname.split("/").filter(Boolean);
  let overlap = Math.min(left.length, right.length);
  while (overlap > 0 && left.slice(-overlap).join("/") !== right.slice(0, overlap).join("/")) overlap--;
  const search = [url.search.slice(1), query].filter(Boolean).join("&");
  return url.origin + "/" + [...left, ...right.slice(overlap)].join("/") + (search ? "?" + search : "");
}

/**
 * Send a JSON request. Retries rate limits, 5xx and network failures; never retries a
 * timeout or a cancelled request. Resolves to the raw Response once it is 2xx.
 */
async function request(url, opts = {}) {
  const { label = "HTTP", method = "POST", headers = {}, body, timeout = 0, maxRetries = 0, retryDelay = 500, signal } = opts;
  for (let attempt = 0; ; attempt++) {
    try {
      return await attemptRequest(url, { label, method, headers, body, timeout, signal });
    } catch (error) {
      if (!error.retryable || attempt >= maxRetries) throw error;
      const backoff = retryDelay * 2 ** attempt * (0.5 + Math.random());
      await sleep(Math.min(error.retryAfter ?? backoff, MAX_RETRY_WAIT), signal, label);
    }
  }
}

async function attemptRequest(url, { label, method, headers, body, timeout, signal }) {
  // The timer restarts on every streamed chunk, so it limits silence, not total length.
  const limit = new AbortController();
  let handle;
  const release = () => clearTimeout(handle);
  const touch = () => { release(); if (timeout > 0) handle = setTimeout(() => limit.abort(), timeout); };
  const fail = error => { release(); return toError(error, { label, timeout, timedOut: limit.signal.aborted, signal }); };

  touch();
  try {
    const response = await fetch(url, {
      method,
      headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, limit.signal]) : limit.signal,
    });
    if (!response.ok) {
      const text = await response.text();
      throw new LLMError(`${label}: HTTP ${response.status} - ${errorDetail(text)}`, {
        status: response.status,
        retryable: RETRYABLE_STATUS.has(response.status),
        retryAfter: parseRetryAfter(response.headers.get("retry-after")),
      });
    }
    return { response, touch, release, fail };
  } catch (error) { throw fail(error); }
}

/** Request and parse a JSON body. With `lenient`, a non-JSON body resolves to `{ raw }`. */
async function requestJSON(url, opts = {}) {
  const label = opts.label || "HTTP";
  const { response, release, fail } = await request(url, opts);
  let text;
  try { text = await response.text(); release(); } catch (error) { throw fail(error); }
  if (!text) return {};
  let parsed;
  try { parsed = JSON.parse(text); }
  catch (cause) {
    if (opts.lenient) return { raw: text };
    throw new LLMError(`${label}: invalid JSON response (HTTP ${response.status})`, { status: response.status, cause });
  }
  if (!opts.lenient && parsed?.error) {
    throw new LLMError(`${label}: HTTP ${response.status} - ${errorDetail(text)}`, { status: response.status });
  }
  return parsed;
}

/** Request and yield each streamed line: SSE `data:` payloads, or raw NDJSON lines. */
async function* requestLines(url, opts = {}) {
  const { response, touch, release, fail } = await request(url, opts);
  const decoder = new TextDecoder();
  let buffer = "";
  const payload = line => {
    const trimmed = line.trim();
    if (opts.ndjson) return trimmed;
    return trimmed.startsWith("data:") ? trimmed.slice(5).trim() : "";
  };
  try {
    for await (const chunk of response.body) {
      release(); // the caller may take its time between chunks
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        const data = payload(line);
        if (data === "[DONE]") return;
        if (data) yield JSON.parse(data);
      }
      touch();
    }
    const last = payload(buffer + decoder.decode());
    if (last && last !== "[DONE]") yield JSON.parse(last);
  } catch (error) { throw fail(error); }
  finally { release(); }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function toError(error, { label, timeout, timedOut, signal }) {
  if (error instanceof LLMError) return error;
  if (signal?.aborted) return new LLMError(`${label}: request aborted`, { code: "aborted", cause: error });
  if (timedOut) return new LLMError(`${label}: request timed out after ${timeout}ms`, { code: "timeout", cause: error });
  if (error instanceof SyntaxError) return new LLMError(`${label}: malformed stream data`, { cause: error });
  // fetch() only says "fetch failed"; the useful part is on its cause, which has a code but
  // often no message when several addresses were tried.
  const { message, code } = error.cause || error;
  const hint = error.cause instanceof AggregateError && code === "ETIMEDOUT"
    ? "; on a slow connection, try NODE_OPTIONS=--network-family-autoselection-attempt-timeout=3000" : "";
  return new LLMError(`${label}: could not connect - ${message || code || error.message}${hint}`, { code: "network", retryable: true, cause: error });
}

function errorDetail(text) {
  try {
    const parsed = JSON.parse(text);
    const detail = parsed.error?.message || parsed.message || parsed.error || parsed.detail;
    if (detail) return typeof detail === "string" ? detail : JSON.stringify(detail).slice(0, 500);
  } catch { /* not JSON */ }
  return text.slice(0, 500) || "request failed";
}

function parseRetryAfter(value) {
  if (!value) return null;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, ms) : null;
}

function sleep(ms, signal, label) {
  return new Promise((resolve, reject) => {
    const aborted = () => { clearTimeout(timer); reject(new LLMError(`${label}: request aborted`, { code: "aborted" })); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", aborted); resolve(); }, ms);
    if (signal?.aborted) return aborted();
    signal?.addEventListener("abort", aborted, { once: true });
  });
}

function splitOnce(text, separator) {
  const index = text.indexOf(separator);
  return index < 0 ? [text, ""] : [text.slice(0, index), text.slice(index + 1)];
}

module.exports = { joinURL, requestJSON, requestLines };
