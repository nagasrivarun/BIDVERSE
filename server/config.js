"use strict";

const env = process.env;
const isProduction = env.NODE_ENV === "production";
const bool = (value, fallback = false) => (value == null ? fallback : /^(1|true|yes|on)$/i.test(String(value)));

const appOrigin = String(env.APP_ORIGIN || "").trim().replace(/\/+$/, "");
const publicUrl = String(env.PUBLIC_BASE_URL || appOrigin).trim().replace(/\/+$/, "");

// Auth throttle. 0 disables the rule (used only by dedicated tests).
const authRateLimit = Math.max(0, Number(env.AUTH_RATE_LIMIT ?? 30));
const authRateWindowMs = Math.max(1000, Number(env.AUTH_RATE_WINDOW_MS || 5 * 60 * 1000));
const uploadWindowMs = Math.max(1000, Number(env.UPLOAD_WINDOW_MS || 60 * 60 * 1000));

const limitRule = (limitName, limitFallback, windowName, windowFallback) => ({
  limit: Math.max(0, Number(env[limitName] ?? limitFallback)),
  windowMs: Math.max(1000, Number(env[windowName] || windowFallback)),
});

const config = {
  isProduction,
  port: Number(env.PORT || 3000),
  host: env.HOST || "0.0.0.0",
  appOrigin,
  publicUrl,
  sessionDays: Math.max(1, Number(env.SESSION_DAYS || 7)),
  // Per-IP auth throttle. Test suites create many accounts from one address.
  authRateLimit,
  authRateWindowMs,
  /*
   * Shared limits, stored in PostgreSQL so every instance counts together.
   * `limit: 0` disables one rule. Scopes are chosen so that neither rotating
   * the account nor rotating the IP is enough to bypass an important one.
   */
  rateLimits: {
    authIp: { limit: authRateLimit, windowMs: authRateWindowMs },
    authAccount: limitRule("AUTH_ACCOUNT_LIMIT", 10, "AUTH_ACCOUNT_WINDOW_MS", 15 * 60 * 1000),
    registerIp: limitRule("REGISTER_RATE_LIMIT", 60, "REGISTER_WINDOW_MS", 60 * 60 * 1000),
    resetAccount: limitRule("RESET_RATE_LIMIT", 5, "RESET_WINDOW_MS", 60 * 60 * 1000),
    roomCreate: limitRule("ROOM_CREATE_LIMIT", 40, "ROOM_CREATE_WINDOW_MS", 60 * 60 * 1000),
    bidUser: limitRule("BID_RATE_LIMIT", 60, "BID_WINDOW_MS", 60 * 1000),
    bidIp: limitRule("BID_IP_LIMIT", 300, "BID_IP_WINDOW_MS", 60 * 1000),
    chatUser: limitRule("CHAT_RATE_LIMIT", 20, "CHAT_WINDOW_MS", 60 * 1000),
    chatIp: limitRule("CHAT_IP_LIMIT", 200, "CHAT_IP_WINDOW_MS", 60 * 1000),
    uploadUser: limitRule("UPLOAD_RATE_LIMIT", 30, "UPLOAD_WINDOW_MS", 60 * 60 * 1000),
    uploadIp: limitRule("UPLOAD_IP_LIMIT", 60, "UPLOAD_IP_WINDOW_MS", 60 * 60 * 1000),
    communityPost: limitRule("POST_RATE_LIMIT", 20, "POST_WINDOW_MS", 60 * 60 * 1000),
    communityComment: limitRule("COMMENT_RATE_LIMIT", 60, "COMMENT_WINDOW_MS", 60 * 60 * 1000),
    // AI calls are the most expensive action a user can trigger.
    aiUser: limitRule("AI_RATE_LIMIT", 30, "AI_WINDOW_MS", 60 * 60 * 1000),
    aiIp: limitRule("AI_IP_LIMIT", 60, "AI_IP_WINDOW_MS", 60 * 60 * 1000),
  },
  // Storage accounting. Frequency is enforced by rateLimits.uploadUser/uploadIp.
  uploads: {
    userFiles: Math.max(1, Number(env.UPLOAD_USER_FILES || 200)),
    userBytes: Math.max(1024, Number(env.UPLOAD_USER_BYTES || 50 * 1024 * 1024)),
    globalFiles: Math.max(1, Number(env.UPLOAD_TOTAL_FILES || 10000)),
    globalBytes: Math.max(1024, Number(env.UPLOAD_TOTAL_BYTES || 5 * 1024 * 1024 * 1024)),
    windowMs: uploadWindowMs,
  },
  // Trust X-Forwarded-* headers only when a reverse proxy you control sets them.
  trustProxy: bool(env.TRUST_PROXY, false),
  // Internal metrics endpoint. With a token set it requires that bearer token;
  // without one only an authenticated admin session may read it.
  metrics: {
    token: String(env.METRICS_TOKEN || ""),
    allowJson: bool(env.METRICS_JSON, true),
  },
  readiness: {
    databaseTimeoutMs: Math.max(100, Number(env.READY_DB_TIMEOUT_MS || 2000)),
  },
  shutdownGraceMs: Math.max(1000, Number(env.SHUTDOWN_GRACE_MS || 10000)),
  uploadDir: env.UPLOAD_DIR || ".uploads",
  maxUploadBytes: Number(env.MAX_UPLOAD_BYTES || 1_500_000),
  // Per-account upload quota window (see server/uploads.js).
  uploadWindowMs: Math.max(1000, Number(env.UPLOAD_WINDOW_MS || 60 * 60 * 1000)),
  mail: {
    resendKey: env.RESEND_API_KEY || "",
    // Overridable so the mocked provider suite can exercise this path.
    resendUrl: env.RESEND_API_URL || "https://api.resend.com/emails",
    apiUrl: env.EMAIL_API_URL || "",
    apiKey: env.EMAIL_API_KEY || "",
    from: env.MAIL_FROM || "BIDVERSE <no-reply@bidverse.local>",
    timeoutMs: Math.max(100, Number(env.EMAIL_TIMEOUT_MS || 10_000)),
  },
  google: {
    clientId: env.GOOGLE_CLIENT_ID || "",
    clientSecret: env.GOOGLE_CLIENT_SECRET || "",
    // Defaults are Google's real endpoints; overridable for the mocked suite.
    authUrl: env.GOOGLE_AUTH_URL || "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: env.GOOGLE_TOKEN_URL || "https://oauth2.googleapis.com/token",
    userinfoUrl: env.GOOGLE_USERINFO_URL || "https://openidconnect.googleapis.com/v1/userinfo",
    timeoutMs: Math.max(100, Number(env.OAUTH_TIMEOUT_MS || 15_000)),
  },
  ai: {
    key: env.OPENAI_API_KEY || env.AI_API_KEY || "",
    baseUrl: (env.AI_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, ""),
    model: env.AI_MODEL || "gpt-4o-mini",
    timeoutMs: Math.max(100, Number(env.AI_TIMEOUT_MS || 20_000)),
    // Hard budgets: no request can exceed these, whatever the model asks for.
    maxTokens: Math.max(100, Number(env.AI_MAX_TOKENS || 900)),
    temperature: Math.min(1, Math.max(0, Number(env.AI_TEMPERATURE || 0.2))),
    maxIterations: Math.min(4, Math.max(1, Number(env.AI_MAX_ITERATIONS || 2))),
    maxToolCalls: Math.min(10, Math.max(1, Number(env.AI_MAX_TOOL_CALLS || 6))),
    dailyCalls: Math.max(1, Number(env.AI_DAILY_CALLS || 60)),
    dailyTokens: Math.max(1000, Number(env.AI_DAILY_TOKENS || 60_000)),
    dailyCostUsd: Math.max(0, Number(env.AI_DAILY_COST_USD || 0.25)),
    costPer1kInput: Math.max(0, Number(env.AI_COST_PER_1K_INPUT || 0.00015)),
    costPer1kOutput: Math.max(0, Number(env.AI_COST_PER_1K_OUTPUT || 0.0006)),
    // Optional neural embeddings. Without them, retrieval uses a deterministic
    // local hashed vector plus lexical scoring (no external service).
    embeddingKey: env.EMBEDDING_API_KEY || env.OPENAI_API_KEY || env.AI_API_KEY || "",
    embeddingUrl: (env.EMBEDDING_BASE_URL || env.AI_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, ""),
    embeddingModel: env.EMBEDDING_MODEL || "text-embedding-3-small",
    // "local" avoids any external call and cost. "openai" enables neural
    // embeddings through an OpenAI-compatible /embeddings endpoint.
    embeddingProvider: String(env.EMBEDDING_PROVIDER || "local").toLowerCase(),
    demoForced: bool(env.AI_DEMO_MODE, false),
    maxQuestionChars: Math.max(100, Number(env.AI_MAX_QUESTION_CHARS || 1000)),
  },
  // Verification/reset links are never exposed by the API in production, even
  // if ALLOW_DEV_LINKS is set by mistake.
  exposeDevLinks: !isProduction && bool(env.ALLOW_DEV_LINKS, true),
  tickLeadership: env.TICK_LEADERSHIP !== "off",
};

config.features = {
  email: Boolean(config.mail.resendKey || (config.mail.apiUrl && config.mail.apiKey)),
  google: Boolean(config.google.clientId && config.google.clientSecret),
  ai: Boolean(config.ai.key),
  // The RAG/agent layer always works: provider when configured, deterministic
  // demo otherwise. It never pretends a model was called in demo mode.
  aiDemo: Boolean(config.ai.demoForced || !config.ai.key),
  aiEmbeddings: Boolean(config.ai.embeddingKey),
};

function requestBase(req) {
  if (!req) return "";
  // Forwarded headers are client-supplied unless a proxy we trust overwrites them.
  const forwardedProto = config.trustProxy ? req.headers["x-forwarded-proto"] : null;
  const forwardedHost = config.trustProxy ? req.headers["x-forwarded-host"] : null;
  const proto =
    String(forwardedProto || "").split(",")[0].trim() || (req.socket && req.socket.encrypted ? "https" : "http");
  const host = String(forwardedHost || req.headers.host || "")
    .split(",")[0]
    .trim();
  return host ? `${proto}://${host}` : "";
}

/**
 * Absolute URL for links sent by email. PUBLIC_BASE_URL / APP_ORIGIN wins;
 * otherwise the request's forwarded origin is used (development and previews).
 */
/**
 * Whether the cookie should be marked Secure. Forwarded protocol headers are
 * only trusted when TRUST_PROXY is on, because any client can send them.
 */
function isSecureRequest(req) {
  if (!req) return false;
  if (config.trustProxy) {
    const proto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
    if (proto === "https") return true;
  }
  if (req.socket && req.socket.encrypted) return true;
  return String(req.headers.origin || "").startsWith("https://");
}

function absoluteUrl(path, req) {
  const base = config.publicUrl || requestBase(req) || `http://localhost:${config.port}`;
  return `${base}${path.startsWith("/") ? path : `/${path}`}`;
}

function validateConfig() {
  const warnings = [];
  if (!appOrigin && isProduction) {
    warnings.push("APP_ORIGIN is not set: same-origin checks will rely on the Host header only.");
  }
  if (isProduction && !publicUrl) {
    warnings.push("PUBLIC_BASE_URL/APP_ORIGIN is not set: verification and reset links use the request Host header.");
  }
  if (isProduction && !env.SESSION_SECRET) {
    warnings.push("SESSION_SECRET is not set; a random per-process secret is used for OAuth state signing.");
  }
  if (isProduction && !config.features.email) {
    warnings.push("No email transport configured (RESEND_API_KEY or EMAIL_API_URL): verification and reset links cannot be delivered.");
  }
  if (isProduction && !config.mail.resendKey && config.mail.from.endsWith("bidverse.local")) {
    warnings.push("MAIL_FROM still points at a placeholder address.");
  }
  if (!config.features.google) warnings.push("Google sign-in is disabled: GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET are not set.");
  if (!config.features.ai) warnings.push("AI model calls are disabled: no OPENAI_API_KEY/AI_API_KEY. The AI layer runs in labelled demo mode.");
  for (const message of warnings) console.warn("[config]", message);
  return warnings;
}

module.exports = { config, absoluteUrl, requestBase, isSecureRequest, validateConfig };
