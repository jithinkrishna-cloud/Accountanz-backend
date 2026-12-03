import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/** The transport is faked: it records what "left", and can say whether it dedupes keys itself (Resend) or not. */
const transport = vi.hoisted(() => ({ sent: [] as { to: string; key?: string }[], dedupes: false, accept: true }));
vi.mock("./mail-transport.js", () => ({
  providerDedupes: () => transport.dedupes,
  transmit: vi.fn(async (m: { to: string | string[]; idempotencyKey?: string }) => {
    if (!transport.accept) return { sent: false };
    transport.sent.push({ to: String(m.to), key: m.idempotencyKey });
    return { sent: true, id: `fake-${transport.sent.length}` };
  }),
}));

const { pool, execute, query, queryOne } = await import("../database/connection.js");
const { sendMail } = await import("./mailer.js");
const { claimDelivery, recordDelivery, STALE_SENDING_MS, PROVIDER_DEDUPE_WINDOW_MS } = await import("./mail-ledger.js");
const { sendDueReminders } = await import("../modules/compliance/compliance.reminders.js");

/**
 * Email delivery is separate from job execution: a job may run again after a crash, and the delivery ledger makes
 * sure each email still goes out at most once. Real database; fake transport. Run with RUN_DB_TESTS=1.
 */
describe.skipIf(process.env.RUN_DB_TESTS !== "1")("email delivery ledger (real DB)", () => {
  const tag = `zz-mail-${Date.now()}`;
  const msg = (key: string, once = true) => ({ to: `${tag}@example.test`, subject: "Reminder", html: "<p>x</p>", text: "x", idempotencyKey: `${tag}/${key}`, once });
  const status = async (key: string) => (await queryOne<{ status: string }>(`SELECT status FROM email_deliveries WHERE idempotency_key = ?`, [`${tag}/${key}`]))?.status;
  const later = (ms: number) => new Date(Date.now() + ms);

  beforeEach(() => {
    transport.sent.length = 0;
    transport.dedupes = false;
    transport.accept = true;
  });
  afterAll(async () => {
    await execute(`DELETE FROM email_deliveries WHERE idempotency_key LIKE ?`, [`%${tag}%`]);
    await pool.end(); // last: the inner block's clean-up runs first
  });

  it("sends a key once, however many times the job calls it", async () => {
    for (let i = 0; i < 3; i++) await sendMail(msg("a"));
    expect(transport.sent).toHaveLength(1);
    expect(await status("a")).toBe("sent");
  });

  it("concurrent senders of the same key: exactly one sends", async () => {
    await Promise.all(Array.from({ length: 8 }, () => sendMail(msg("race"))));
    expect(transport.sent).toHaveLength(1);
  });

  it("leaves ordinary (not once) emails as they were: no ledger, the provider key only", async () => {
    await sendMail(msg("plain", false));
    await sendMail(msg("plain", false));
    expect(transport.sent).toHaveLength(2);
    expect(await status("plain")).toBeUndefined();
  });

  it("a refused send is tried again by the next run, then counts as sent", async () => {
    transport.accept = false;
    expect((await sendMail(msg("refused"))).sent).toBe(false);
    expect(await status("refused")).toBe("failed");
    transport.accept = true;
    expect((await sendMail(msg("refused"))).sent).toBe(true);
    expect((await sendMail(msg("refused"))).skipped).toBe("already-sent");
    expect(transport.sent).toHaveLength(1);
  });

  it("a send interrupted by a crash is not repeated when the provider can't drop the duplicate", async () => {
    // The job claimed it and handed it to the transport, which may have accepted it; then the process died.
    expect(await claimDelivery(`${tag}/crash`, "x@example.test", "s", false)).toBe("go");
    expect(await claimDelivery(`${tag}/crash`, "x@example.test", "s", false)).toBe("in-progress"); // still within the send window
    expect(await claimDelivery(`${tag}/crash`, "x@example.test", "s", false, later(STALE_SENDING_MS + 1000))).toBe("unknown");
    expect(await status("crash")).toBe("unknown");
    expect(await claimDelivery(`${tag}/crash`, "x@example.test", "s", true, later(STALE_SENDING_MS + 2000))).toBe("unknown"); // stays settled
  });

  it("an interrupted send is retried with the same key when the provider drops duplicates (within its window)", async () => {
    expect(await claimDelivery(`${tag}/resend`, "x@example.test", "s", true)).toBe("go");
    const t = later(STALE_SENDING_MS + 1000);
    const takers = await Promise.all([1, 2, 3].map(() => claimDelivery(`${tag}/resend`, "x@example.test", "s", true, t)));
    expect(takers.filter((c) => c === "go")).toHaveLength(1); // one worker takes it over
    await recordDelivery(`${tag}/resend`, { sent: true, id: "p-1" });
    expect(await claimDelivery(`${tag}/resend`, "x@example.test", "s", true, later(STALE_SENDING_MS * 2))).toBe("already-sent");

    expect(await claimDelivery(`${tag}/old`, "x@example.test", "s", true)).toBe("go");
    expect(await claimDelivery(`${tag}/old`, "x@example.test", "s", true, later(PROVIDER_DEDUPE_WINDOW_MS + 1000))).toBe("unknown"); // outside the window
  });

  describe("compliance reminders", () => {
    let clientId = 0;
    let ownerId = 0;
    let filingId = 0;
    const ownerEmail = `${tag}-owner@example.test`;

    beforeAll(async () => {
      ownerId = (await execute(`INSERT INTO users (email, full_name, portal_role, status) VALUES (?, 'Filing Owner', 'bookkeeper', 'active')`, [ownerEmail])).insertId;
      clientId = (await execute(`INSERT INTO clients (legal_name, status) VALUES (?, 'active')`, [tag])).insertId;
      filingId = (
        await execute(
          `INSERT INTO compliance_filings (client_id, rule_code, period_label, period_start, period_end, due_date, original_due_date, handled_by, assignee_id)
           VALUES (?, 'GSTR3B', '2026-11', '2026-11-01', '2026-11-30', CURDATE() + INTERVAL 2 DAY, CURDATE() + INTERVAL 2 DAY, 'team', ?)`,
          [clientId, ownerId],
        )
      ).insertId;
    });
    afterAll(async () => {
      await execute(`DELETE FROM clients WHERE id = ?`, [clientId]); // filings and their reminders cascade
      await execute(`DELETE FROM users WHERE id = ?`, [ownerId]); // and their notifications
    });

    const mine = () => transport.sent.filter((m) => m.to === ownerEmail);
    const bell = async () => (await query<{ n: number }>(`SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND event_key = ?`, [ownerId, `compliance/${filingId}/due_2`]))[0].n;

    it("a crash after the email went out but before the reminder was recorded doesn't send it again", async () => {
      await sendDueReminders();
      expect(mine()).toEqual([{ to: ownerEmail, key: `compliance/${filingId}/due_2/${ownerEmail}` }]);
      expect(await bell()).toBe(1);

      // The process died before it recorded the reminder: the next run finds the filing "not yet reminded".
      await execute(`DELETE FROM compliance_reminders WHERE filing_id = ?`, [filingId]);
      await sendDueReminders();
      expect(mine()).toHaveLength(1); // no second email
      expect(await bell()).toBe(1); // no second bell notice
      const marks = await query<{ kind: string }>(`SELECT kind FROM compliance_reminders WHERE filing_id = ? ORDER BY kind`, [filingId]);
      expect(marks.map((m) => m.kind).sort()).toEqual(["due_2", "due_7"]); // and now it's recorded, as before
    });

    it("a normal second run sends nothing (unchanged behaviour)", async () => {
      await sendDueReminders();
      expect(mine()).toHaveLength(0);
    });
  });
});
