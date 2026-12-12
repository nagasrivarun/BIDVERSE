"use strict";
const { config } = require("./config");

// Logs must never carry a full email address: it is private user data.
function maskAddress(value) {
  const [local, domain] = String(value || "").split("@");
  if (!domain) return "***";
  return `${String(local).slice(0, 1)}***@${domain}`;
}

async function post(url, key, payload) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.mail.timeoutMs);
  try {
    return await fetch(url, {
      method: "POST",
      signal: controller.signal,
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Sends mail through whatever transport is configured.
 * No transport configured is not treated as success: the caller must tell the
 * user the link could not be delivered instead of pretending it was emailed.
 */
async function sendMail({ to, subject, text }) {
  if (!to) return { sent: false, transport: "none", reason: "No email address on the account" };

  if (config.mail.resendKey) {
    try {
      const res = await post(config.mail.resendUrl, config.mail.resendKey, {
        from: config.mail.from,
        to: [to],
        subject,
        text,
      });
      if (!res.ok) {
        // Do not log the provider body: it can echo the recipient and message.
        await res.text().catch(() => "");
        console.error("[mail] Resend rejected the message", res.status);
        return { sent: false, transport: "resend", reason: `Provider returned ${res.status}` };
      }
      return { sent: true, transport: "resend" };
    } catch (e) {
      if (e.name === "AbortError") {
        console.error("[mail] Resend request timed out");
        return { sent: false, transport: "resend", reason: "Provider timed out" };
      }
      console.error("[mail] Resend request failed", e.message);
      return { sent: false, transport: "resend", reason: "Provider unreachable" };
    }
  }

  if (config.mail.apiUrl && config.mail.apiKey) {
    try {
      const res = await post(config.mail.apiUrl, config.mail.apiKey, {
        from: config.mail.from,
        to,
        subject,
        text,
      });
      if (!res.ok) {
        console.error("[mail] EMAIL_API_URL rejected the message", res.status);
        return { sent: false, transport: "http", reason: `Provider returned ${res.status}` };
      }
      return { sent: true, transport: "http" };
    } catch (e) {
      if (e.name === "AbortError") {
        console.error("[mail] EMAIL_API_URL request timed out");
        return { sent: false, transport: "http", reason: "Provider timed out" };
      }
      console.error("[mail] EMAIL_API_URL request failed", e.message);
      return { sent: false, transport: "http", reason: "Provider unreachable" };
    }
  }

  // Development fallback. The message body carries verification and password
  // reset tokens, so it must never reach the server log; the API returns a
  // dedicated devLink when dev links are enabled instead.
  console.log(`[mail:console] suppressed (no transport): to=${maskAddress(to)} subject=${subject}`);
  return { sent: false, transport: "console", reason: "No email transport configured" };
}

module.exports = { sendMail };
