"use strict";
const { ApiError } = require("./auth");
const { config } = require("./config");

const SYSTEM_PROMPT =
  "You are an auction analyst for a fantasy sports auction platform. Use ONLY the numbers provided. " +
  "Never invent player statistics, prices, fixtures or results. If the data is thin, say so. " +
  "Reply in 3-5 short sentences of plain text, no markdown, no headings.";

function buildPrompt(context) {
  return [
    `Sport: ${context.room.team ? context.room.team.name : "unknown team"} in ${context.room.competition}.`,
    `Purse: ${context.purse} Cr. Spent: ${context.spent} Cr. Remaining: ${context.remaining} Cr.`,
    `Squad: ${context.squadSize}/${context.maxSquad}. Overseas players: ${context.overseas}. Average buy: ${context.avgBuy} Cr.`,
    `Spend by role: ${context.roleBreakdown.map((r) => `${r.role} ${r.spend} Cr (${r.count})`).join(", ") || "none"}.`,
    `Top buys: ${context.topBuys.map((p) => `${p.name} ${p.price} Cr (base ${p.basePrice})`).join(", ") || "none"}.`,
    "Give a short, factual assessment of squad balance and budget efficiency from these figures only.",
  ].join("\n");
}

async function insights(context) {
  if (!config.features.ai) {
    throw new ApiError(
      503,
      "AI analytics is not configured. Set OPENAI_API_KEY (and optionally AI_MODEL / AI_BASE_URL) on the server."
    );
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.ai.timeoutMs);
  try {
    const res = await fetch(`${config.ai.baseUrl}/chat/completions`, {
      method: "POST",
      signal: controller.signal,
      headers: { authorization: `Bearer ${config.ai.key}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: config.ai.model,
        temperature: 0.4,
        max_tokens: 320,
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: buildPrompt(context) },
        ],
      }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      console.error("[ai] provider error", res.status, detail.slice(0, 300));
      throw new ApiError(502, `The AI provider returned ${res.status}. Check the API key and model name.`);
    }
    const data = await res.json().catch(() => null);
    if (!data) throw new ApiError(502, "The AI provider returned an invalid response");
    const text = data?.choices?.[0]?.message?.content;
    if (!text || typeof text !== "string") throw new ApiError(502, "The AI provider returned an empty response");
    return { text: text.trim().slice(0, 1200), model: config.ai.model };
  } catch (e) {
    if (e instanceof ApiError) throw e;
    if (e.name === "AbortError") throw new ApiError(504, "The AI provider timed out");
    throw new ApiError(502, "Could not reach the AI provider");
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { insights, buildPrompt };
