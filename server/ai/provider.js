"use strict";
/**
 * OpenAI-compatible chat provider.
 * Only the selected evidence and aggregate facts are sent. The key is read
 * from configuration and is never logged, returned or put in an error message.
 */
const { config } = require("../config");

class ProviderError extends Error {
  constructor(message, { kind = "provider", status = 502 } = {}) {
    super(message);
    this.name = "ProviderError";
    this.kind = kind;
    this.status = status;
  }
}

async function callModel({ system, messages, maxTokens, temperature, timeoutMs, fetchImpl = fetch }) {
  if (!config.ai.key) throw new ProviderError("No AI provider is configured", { kind: "unconfigured", status: 503 });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(100, timeoutMs || config.ai.timeoutMs));
  const started = Date.now();
  try {
    const res = await fetchImpl(`${config.ai.baseUrl}/chat/completions`, {
      method: "POST",
      signal: controller.signal,
      headers: { authorization: `Bearer ${config.ai.key}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: config.ai.model,
        temperature,
        max_tokens: Math.min(maxTokens || config.ai.maxTokens, config.ai.maxTokens),
        response_format: { type: "json_object" },
        messages: [{ role: "system", content: system }, ...messages],
      }),
    });
    if (!res.ok) {
      // Drain the body but never log or forward it: providers can echo input.
      await res.text().catch(() => "");
      const kind = res.status === 429 ? "rate_limited" : res.status === 401 || res.status === 403 ? "auth" : "provider";
      throw new ProviderError(`AI provider returned ${res.status}`, { kind, status: 502 });
    }
    const data = await res.json().catch(() => null);
    const text = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (!text || typeof text !== "string") throw new ProviderError("AI provider returned an empty response");
    const usage = (data && data.usage) || {};
    return {
      text,
      model: (data && data.model) || config.ai.model,
      promptTokens: Number(usage.prompt_tokens || 0),
      completionTokens: Number(usage.completion_tokens || 0),
      durationMs: Date.now() - started,
    };
  } catch (e) {
    if (e instanceof ProviderError) throw e;
    if (e.name === "AbortError") throw new ProviderError("AI provider timed out", { kind: "timeout", status: 504 });
    throw new ProviderError("Could not reach the AI provider", { kind: "network", status: 502 });
  } finally {
    clearTimeout(timer);
  }
}

function estimateCost(promptTokens, completionTokens) {
  const input = (promptTokens / 1000) * config.ai.costPer1kInput;
  const output = (completionTokens / 1000) * config.ai.costPer1kOutput;
  return Number((input + output).toFixed(6));
}

module.exports = { ProviderError, callModel, estimateCost };
