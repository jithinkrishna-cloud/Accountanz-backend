import { logger } from "./logger.js";
import { claimDelivery, recordDelivery } from "./mail-ledger.js";
import { providerDedupes, transmit } from "./mail-transport.js";

export interface MailMessage {
  to: string | string[];
  subject: string;
  html: string;
  text: string;
  /**
   * Same key = same e-mail: Resend drops a repeat within 24h. Use one key per event
   * (e.g. `task-returned/42/review-7`) or per attempt for one-time links.
   */
  idempotencyKey?: string;
  /**
   * Never deliver this key twice, however often the caller runs (needs idempotencyKey). Background jobs set this:
   * they can run again after a crash or retry, and the delivery ledger then skips what already went out.
   */
  once?: boolean;
}

export interface MailResult {
  sent: boolean;
  id?: string;
  /** Not sent this time because the ledger says it already went out (or may have). */
  skipped?: "already-sent" | "in-progress" | "unknown";
}

/**
 * The only way e-mail leaves the app. Never throws: a failed e-mail must not undo the action that
 * triggered it (an invite still exists, a review still counts). Failures are logged with the reason.
 */
export async function sendMail(message: MailMessage): Promise<MailResult> {
  const recipients = Array.isArray(message.to) ? message.to : [message.to];
  if (recipients.length === 0) return { sent: false };
  if (!message.once || !message.idempotencyKey) return transmit(message);

  const key = message.idempotencyKey;
  let claim;
  try {
    claim = await claimDelivery(key, recipients.join(", "), message.subject, providerDedupes());
  } catch (err) {
    // Without the ledger we can't tell whether it already went out: skip rather than risk a duplicate.
    logger.error({ err, key }, "Email delivery ledger unavailable; email not sent");
    return { sent: false };
  }
  // Already sent counts as sent for callers that tally or release their own claims.
  if (claim === "already-sent") return { sent: true, skipped: claim };
  if (claim !== "go") return { sent: false, skipped: claim };

  const result = await transmit(message);
  try {
    await recordDelivery(key, result.sent ? { sent: true, id: result.id } : { sent: false, error: "Transport did not accept the email" });
  } catch (err) {
    // The row stays "sending": a later run treats it as interrupted (resent only where the provider dedupes the key).
    logger.error({ err, key }, "Couldn't record email delivery");
  }
  return result;
}
