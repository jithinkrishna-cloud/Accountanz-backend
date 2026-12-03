import { execute, query } from "../../database/connection.js";
import { complianceDigestEmail, complianceDueEmail, filingFiledEmail } from "../../emails/compliance-templates.js";
import { logger } from "../../utils/logger.js";
import { sendMail } from "../../utils/mailer.js";
import { listOwnerContacts } from "../notifications/notification.repository.js";
import { dmy, notifyInApp } from "../notifications/inbox.service.js";
import { activeAssignmentSql } from "../access/client-access.js";
import { RULE_BY_CODE } from "./compliance.rules.js";

/**
 * Compliance reminders, run with the generation job (every few hours; each reminder is logged so it goes out once):
 *  - 7 days before, 2 days before and on the due day: the owner (the client's finance manager too on the last two);
 *  - once a day: each owner gets their overdue filings, admins get everything overdue;
 *  - when our team files something, the client's owners are told (with the acknowledgement).
 * Only filings our team handles; the client's own filings appear in their portal.
 */

const KINDS = [
  { kind: "due_0", maxDays: 0 },
  { kind: "due_2", maxDays: 2 },
  { kind: "due_7", maxDays: 7 },
] as const;

const ruleName = (code: string) => RULE_BY_CODE.get(code)?.name ?? code;
const today = () => new Date().toISOString().slice(0, 10);

interface DueRow {
  id: number;
  client_id: number;
  client_name: string;
  rule_code: string;
  period_label: string;
  due_date: string;
  days_left: number;
  owner_email: string | null;
  owner_name: string | null;
  sent: string | null;
}

async function dueSoon() {
  return query<DueRow>(
    `SELECT f.id, f.client_id, COALESCE(c.trade_name, c.legal_name) AS client_name, f.rule_code, f.period_label, f.due_date,
            DATEDIFF(f.due_date, CURDATE()) AS days_left, u.email AS owner_email, u.full_name AS owner_name,
            (SELECT GROUP_CONCAT(r.kind) FROM compliance_reminders r WHERE r.filing_id = f.id) AS sent
       FROM compliance_filings f JOIN clients c ON c.id = f.client_id LEFT JOIN users u ON u.id = f.assignee_id AND u.status = 'active'
      WHERE f.handled_by = 'team' AND f.status IN ('upcoming', 'in_progress', 'waiting_client')
        AND f.due_date BETWEEN CURDATE() AND CURDATE() + INTERVAL 7 DAY`,
  );
}

const financeManagers = (clientId: number) =>
  query<{ email: string; full_name: string }>(
    `SELECT DISTINCT u.email, u.full_name FROM assignments a JOIN users u ON u.id = a.user_id
      WHERE a.client_id = ? AND a.team_role = 'finance_manager' AND u.status = 'active' AND ${activeAssignmentSql("a")}`,
    [clientId],
  );

/** Sends the most urgent reminder a filing has reached and not yet had (a filing created 2 days out skips the 7-day one). */
export async function sendDueReminders() {
  let sent = 0;
  for (const f of await dueSoon()) {
    const days = Number(f.days_left);
    const had = new Set((f.sent ?? "").split(",").filter(Boolean));
    const reached = KINDS.filter((k) => days <= k.maxDays);
    const kind = reached[0];
    if (!kind || had.has(kind.kind)) continue;

    const recipients = new Map<string, string>();
    if (f.owner_email) recipients.set(f.owner_email, f.owner_name ?? "there");
    if (kind.kind !== "due_7") for (const fm of await financeManagers(f.client_id)) recipients.set(fm.email, fm.full_name);
    await notifyInApp([...recipients.keys()], {
      event: `compliance/${f.id}/${kind.kind}`,
      category: "compliance",
      title: `${ruleName(f.rule_code)} ${f.period_label} ${days === 0 ? "is due today" : `is due in ${days} day${days === 1 ? "" : "s"}`}`,
      body: `${f.client_name} · due ${dmy(f.due_date)}`,
      clientId: f.client_id,
      link: (p) => (p === "app" ? null : `/${p}/compliance`),
    });
    for (const [email, name] of recipients) {
      const content = complianceDueEmail({ recipientName: name, ownerName: f.owner_name, daysLeft: days, portal: "team", filing: { clientName: f.client_name, ruleName: ruleName(f.rule_code), periodLabel: f.period_label, dueDate: f.due_date } });
      await sendMail({ to: email, ...content, idempotencyKey: `compliance/${f.id}/${kind.kind}/${email}`, once: true });
    }
    // Mark this and every less urgent one as done, so they never go out late.
    for (const k of reached) await execute(`INSERT IGNORE INTO compliance_reminders (filing_id, kind) VALUES (?, ?)`, [f.id, k.kind]);
    sent++;
  }
  return sent;
}

interface OverdueRow {
  id: number;
  client_name: string;
  rule_code: string;
  period_label: string;
  due_date: string;
  days_overdue: number;
  assignee_id: number | null;
  owner_name: string | null;
  owner_email: string | null;
}

/** Once a day: owners get their own overdue filings; admins get all of them. */
export async function sendOverdueDigests() {
  const rows = await query<OverdueRow>(
    `SELECT f.id, COALESCE(c.trade_name, c.legal_name) AS client_name, f.rule_code, f.period_label, f.due_date,
            DATEDIFF(CURDATE(), f.due_date) AS days_overdue, f.assignee_id, u.full_name AS owner_name, u.email AS owner_email
       FROM compliance_filings f JOIN clients c ON c.id = f.client_id LEFT JOIN users u ON u.id = f.assignee_id AND u.status = 'active'
      WHERE f.handled_by = 'team' AND f.status IN ('upcoming', 'in_progress', 'waiting_client') AND f.due_date < CURDATE()
      ORDER BY f.due_date`,
  );
  if (!rows.length) return 0;
  const already = new Set((await query<{ user_id: number }>(`SELECT user_id FROM compliance_digests WHERE sent_on = CURDATE()`)).map((r) => r.user_id));
  const item = (r: OverdueRow) => ({ clientName: r.client_name, ruleName: ruleName(r.rule_code), periodLabel: r.period_label, dueDate: r.due_date, ownerName: r.owner_name, daysOverdue: Number(r.days_overdue) });
  let sent = 0;

  const byOwner = new Map<number, OverdueRow[]>();
  for (const r of rows) if (r.assignee_id && r.owner_email) byOwner.set(r.assignee_id, [...(byOwner.get(r.assignee_id) ?? []), r]);
  for (const [userId, list] of byOwner) {
    if (already.has(userId)) continue;
    const first = list[0]!;
    await notifyInApp([userId], {
      event: `compliance-digest/${today()}`,
      category: "compliance",
      title: `${list.length} of your filing${list.length === 1 ? " is" : "s are"} overdue`,
      body: list.slice(0, 3).map((r) => `${ruleName(r.rule_code)} ${r.period_label} (${r.client_name})`).join(", ") + (list.length > 3 ? "…" : ""),
      link: (p) => (p === "app" ? null : `/${p}/compliance`),
    });
    const content = complianceDigestEmail({ recipientName: first.owner_name ?? "there", items: list.map(item), scope: "mine", portal: "team" });
    await sendMail({ to: first.owner_email!, ...content, idempotencyKey: `compliance-digest/${userId}/${today()}`, once: true });
    await execute(`INSERT IGNORE INTO compliance_digests (user_id, sent_on, items) VALUES (?, CURDATE(), ?)`, [userId, list.length]);
    sent++;
  }

  const admins = await query<{ id: number; email: string; full_name: string }>(`SELECT id, email, full_name FROM users WHERE portal_role IN ('super_admin', 'ops_admin') AND status = 'active'`);
  for (const a of admins) {
    if (already.has(a.id) || byOwner.has(a.id)) continue;
    await notifyInApp([a.id], {
      event: `compliance-digest/${today()}`,
      category: "compliance",
      title: `${rows.length} filing${rows.length === 1 ? " is" : "s are"} overdue across clients`,
      body: rows.slice(0, 3).map((r) => `${ruleName(r.rule_code)} ${r.period_label} (${r.client_name})`).join(", ") + (rows.length > 3 ? "…" : ""),
      link: "/admin/compliance",
    });
    const content = complianceDigestEmail({ recipientName: a.full_name, items: rows.map(item), scope: "all", portal: "admin" });
    await sendMail({ to: a.email, ...content, idempotencyKey: `compliance-digest/${a.id}/${today()}`, once: true });
    await execute(`INSERT IGNORE INTO compliance_digests (user_id, sent_on, items) VALUES (?, CURDATE(), ?)`, [a.id, rows.length]);
    sent++;
  }
  return sent;
}

export async function runReminders() {
  try {
    const due = await sendDueReminders();
    const digests = await sendOverdueDigests();
    if (due || digests) logger.info(`Compliance reminders: ${due} due reminder(s), ${digests} overdue digest(s)`);
  } catch (err) {
    logger.error({ err }, "Compliance reminders failed");
    throw err; // so the job shows as failed; the steps after it still run
  }
}

/** Our team filed something: tell the client's owners, once. Never throws. */
export async function notifyFiled(f: { id: number; client_id: number; client_name: string; rule_code: string; period_label: string; due_date: string; handled_by: string }, ack: string, filedOn: string) {
  if (f.handled_by !== "team") return;
  try {
    const r = await execute(`INSERT IGNORE INTO compliance_reminders (filing_id, kind) VALUES (?, 'filed')`, [f.id]);
    if (!r.affectedRows) return; // already told (e.g. re-filed after a correction)
    const owners = await listOwnerContacts(f.client_id);
    await notifyInApp(owners.map((c) => c.id), {
      event: `compliance-filed/${f.id}`,
      category: "compliance",
      title: `${ruleName(f.rule_code)} ${f.period_label} has been filed`,
      body: `Acknowledgement ${ack} · filed on ${dmy(filedOn)}`,
      clientId: f.client_id,
      link: "/app/compliance",
    });
    for (const c of owners) {
      const content = filingFiledEmail({ recipientName: c.full_name, acknowledgementNo: ack, filedOn, filing: { clientName: f.client_name, ruleName: ruleName(f.rule_code), periodLabel: f.period_label, dueDate: f.due_date } });
      await sendMail({ to: c.email, ...content, idempotencyKey: `compliance-filed/${f.id}/${c.email}` });
    }
  } catch (err) {
    logger.error({ err, filingId: f.id }, "Couldn't tell the client about a filing");
  }
}

