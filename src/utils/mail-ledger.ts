import { createHash } from "node:crypto";
import { execute, queryOne } from "../database/connection.js";
import { logger } from "./logger.js";

/**
 * The email delivery ledger: one row per idempotency key, so an email a background job sends goes out at most once,
 * even when the job runs again after a crash or a retry. Job execution and email delivery are separate: the job may
 * repeat, the ledger decides whether this email still needs to go out.
 *
 *  sending → sent      the transport accepted it; the key is never sent again
 *  sending → failed    the transport refused it; the next run may try again
 *  sending → unknown   interrupted mid-send and not safe to resend (see below); never sent again
 */

/** A send still marked "sending" after this long was interrupted (sendMail's own retries take seconds). */
export const STALE_SENDING_MS = 10 * 60_000;
/** Resend drops a repeat of the same key for 24 hours; stay inside that with a margin. */
export const PROVIDER_DEDUPE_WINDOW_MS = 23 * 60 * 60_000;

export type Claim = "go" | "already-sent" | "in-progress" | "unknown";

const hash = (key: string) => createHash("sha256").update(key).digest("hex");
const ms = (d: Date) => d.toISOString().slice(0, 23).replace("T", " ");

/**
 * Takes the right to send this key now. "go" means send it; anything else means don't.
 * An interrupted send is taken over only when the provider would itself drop a repeat of the same key.
 */
export async function claimDelivery(key: string, recipient: string, subject: string, providerDedupes: boolean, now = new Date()): Promise<Claim> {
  const h = hash(key);
  try {
    await execute(
      `INSERT INTO email_deliveries (key_hash, idempotency_key, recipient, subject, status, first_attempt_at, last_attempt_at) VALUES (?, ?, ?, ?, 'sending', ?, ?)`,
      [h, key.slice(0, 500), recipient.slice(0, 255), subject.slice(0, 255), ms(now), ms(now)],
    );
    return "go";
  } catch (err) {
    if ((err as { code?: string }).code !== "ER_DUP_ENTRY") throw err;
  }
  const row = await queryOne<{ status: string; first_attempt_at: string; last_attempt_at: string }>(
    `SELECT status, first_attempt_at, last_attempt_at FROM email_deliveries WHERE key_hash = ?`,
    [h],
  );
  if (!row) return "in-progress"; // deleted between the two statements: let the next run decide
  if (row.status === "sent") return "already-sent";
  if (row.status === "unknown") return "unknown";
  if (row.status === "failed") {
    // Compare-and-set: only one worker turns a failed delivery back into a send.
    const r = await execute(`UPDATE email_deliveries SET status = 'sending', attempts = attempts + 1, last_attempt_at = ? WHERE key_hash = ? AND status = 'failed'`, [ms(now), h]);
    return r.affectedRows ? "go" : "in-progress";
  }
  // "sending": someone is sending it now, or a send was interrupted.
  const age = now.getTime() - Date.parse(`${row.last_attempt_at.replace(" ", "T")}Z`);
  if (age < STALE_SENDING_MS) return "in-progress";
  const sinceFirst = now.getTime() - Date.parse(`${row.first_attempt_at.replace(" ", "T")}Z`);
  if (providerDedupes && sinceFirst < PROVIDER_DEDUPE_WINDOW_MS) {
    const r = await execute(
      `UPDATE email_deliveries SET attempts = attempts + 1, last_attempt_at = ? WHERE key_hash = ? AND status = 'sending' AND last_attempt_at = ?`,
      [ms(now), h, row.last_attempt_at],
    );
    return r.affectedRows ? "go" : "in-progress";
  }
  // The transport may already have accepted it, and nothing would stop a second copy: don't risk it.
  await execute(`UPDATE email_deliveries SET status = 'unknown', last_error = 'Interrupted mid-send; not resent to avoid a duplicate' WHERE key_hash = ? AND status = 'sending'`, [h]);
  logger.warn({ key }, "Email delivery interrupted earlier; not resent to avoid a duplicate");
  return "unknown";
}

export async function recordDelivery(key: string, outcome: { sent: true; id?: string } | { sent: false; error: string }, now = new Date()) {
  if (outcome.sent) {
    await execute(`UPDATE email_deliveries SET status = 'sent', sent_at = ?, provider_id = ?, last_error = NULL WHERE key_hash = ?`, [ms(now), outcome.id?.slice(0, 120) ?? null, hash(key)]);
  } else {
    await execute(`UPDATE email_deliveries SET status = 'failed', last_error = ? WHERE key_hash = ?`, [outcome.error.slice(0, 500), hash(key)]);
  }
}
