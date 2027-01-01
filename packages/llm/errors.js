"use strict";

/** Any failure talking to a model provider or remote bridge endpoint. */
class LLMError extends Error {
  /**
   * @param {string} message
   * @param {{status?:number, code?:string, retryable?:boolean, retryAfter?:number|null, cause?:unknown}} [info]
   */
  constructor(message, info = {}) {
    super(message, info.cause === undefined ? undefined : { cause: info.cause });
    this.name = "LLMError";
    this.status = info.status ?? null;
    this.code = info.code ?? null;
    this.retryable = info.retryable ?? false;
    this.retryAfter = info.retryAfter ?? null;
  }
}

class LLMConfigError extends LLMError {
  constructor(message) { super(message, { code: "config" }); this.name = "LLMConfigError"; }
}

module.exports = { LLMError, LLMConfigError };
