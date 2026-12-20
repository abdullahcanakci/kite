import type { Env } from "../env";
import { AppError } from "../lib/util";

/** What Kite sends. Addresses are bare and already validated; headers are already allowlisted. */
export interface OutgoingMail {
  from: string;
  to: string[];
  subject: string;
  text?: string;
  html?: string;
  replyTo?: string;
  headers?: Record<string, string>;
}

export interface SendResult {
  /** The id Cloudflare returned. Whether it equals the Message-ID header or the delivery events' id is unverified. */
  providerId: string;
}

/** Messages for the codes listed in docs/cloudflare-notes.md. Cloudflare's own text is not shown. */
const MESSAGES: Record<string, string> = {
  E_SENDER_NOT_VERIFIED: "The sender address is not verified for Email Sending",
  E_SENDER_DOMAIN_NOT_AVAILABLE: "The sender's domain is not available for Email Sending",
  E_SENDER_DOMAIN_NOT_CONFIGURED: "The sender's domain is not set up for Email Sending",
  E_EMAIL_SENDING_NOT_READY: "Email Sending is not ready for this account",
  E_RECIPIENT_NOT_ALLOWED: "Cloudflare does not allow sending to this recipient",
  E_RECIPIENT_PLAN_RESTRICTED: "The account's plan does not allow sending to this recipient",
  E_RECIPIENT_SUPPRESSED: "A recipient is on Cloudflare's suppression list",
  E_RATE_LIMIT_EXCEEDED: "Cloudflare's sending rate limit was reached; try again later",
  E_DAILY_LIMIT_EXCEEDED: "Cloudflare's daily sending limit was reached",
  E_VALIDATION_ERROR: "Cloudflare rejected the message as invalid",
  E_CONTENT_TOO_LARGE: "The message is too large to send",
  E_DELIVERY_FAILED: "Cloudflare could not deliver the message",
};

function toAppError(error: unknown): AppError {
  const code = typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : "";
  if (!/^E_[A-Z0-9_]{1,60}$/.test(code)) {
    return new AppError(502, "send_failed", "Cloudflare refused to send the message");
  }
  const message = MESSAGES[code] ?? (code.startsWith("E_HEADER_") ? "Cloudflare rejected a message header" : "Cloudflare refused to send the message");
  return new AppError(502, code.toLowerCase(), `${message} (${code})`);
}

/** The single place that touches the send_email binding. Tests observe it with vi.spyOn(env.EMAIL, "send"). */
export async function sendMail(env: Env, mail: OutgoingMail): Promise<SendResult> {
  const builder: EmailMessageBuilder = {
    from: mail.from,
    to: mail.to,
    subject: mail.subject,
    ...(mail.text ? { text: mail.text } : {}),
    ...(mail.html ? { html: mail.html } : {}),
    ...(mail.replyTo ? { replyTo: mail.replyTo } : {}),
    ...(mail.headers && Object.keys(mail.headers).length ? { headers: mail.headers } : {}),
  };
  let result: EmailSendResult;
  try {
    result = await env.EMAIL.send(builder);
  } catch (error) {
    throw toAppError(error);
  }
  return { providerId: typeof result?.messageId === "string" ? result.messageId : "" };
}
