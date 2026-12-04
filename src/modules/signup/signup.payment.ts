import type { PoolConnection } from "mysql2/promise";
import { execute, query, queryOne } from "../../database/connection.js";
import type { AuthUser } from "../../types/auth.types.js";
import { recordAudit } from "../audit/audit.service.js";
import { notifyInApp } from "../notifications/inbox.service.js";
import { listAdminContacts } from "../notifications/notification.repository.js";
import { acceptOnCase } from "../onboarding/onboarding.service.js";
import * as onboardingRepo from "../onboarding/onboarding.repository.js";

/** Signup steps that hang off payments; kept apart from signup.service so the payment code can import them. */

/**
 * Runs inside the payment transaction when an invoice is fully paid. If it is a signup invoice, the onboarding case
 * is accepted on the chosen package (no assessment) and the engagement moves to accepted. Returns the case id so
 * the caller can tell admins after commit.
 */
export async function completePaidSignup(invoiceId: number, payerId: number | null, conn: PoolConnection): Promise<number | null> {
  const row = await queryOne<{ id: number }>(`SELECT id FROM onboarding_cases WHERE signup_invoice_id = ? FOR UPDATE`, [invoiceId], conn);
  if (!row) return null;
  const oc = await onboardingRepo.lockCase(row.id, conn);
  if (!oc || oc.stage === "accepted") return null;
  const owner = payerId
    ? await queryOne<{ id: number; email: string; full_name: string; portal_role: string }>(`SELECT id, email, full_name, portal_role FROM users WHERE id = ?`, [payerId], conn)
    : null;
  const actor = owner ? ({ id: owner.id, email: owner.email, fullName: owner.full_name, role: owner.portal_role } as AuthUser) : null;

  await onboardingRepo.setStage(oc.id, "accepted", conn);
  const details = actor ? await acceptOnCase(actor, oc, "client", conn) : "";
  await execute(`UPDATE onboarding_cases SET signup_completed_at = COALESCE(signup_completed_at, UTC_TIMESTAMP()), signup_step = 9 WHERE id = ?`, [oc.id], conn);
  await recordAudit(actor, { action: "Proposal accepted", entityType: "OnboardingCase", entityId: oc.id, clientId: oc.client_id, details: `Paid online at signup; package confirmed without assessment${details}` }, conn);
  return oc.id;
}

/** Tells every admin about a signup that needs them. */
export async function notifyAdmins(caseId: number, what: string, body: string) {
  try {
    const admins = await listAdminContacts();
    const c = await queryOne<{ client_id: number; company: string }>(
      `SELECT oc.client_id, c.legal_name AS company FROM onboarding_cases oc JOIN clients c ON c.id = oc.client_id WHERE oc.id = ?`,
      [caseId],
    );
    await notifyInApp(
      admins.map((a) => a.id),
      { event: `signup/${caseId}/${what}`, category: "admin", title: `${c?.company ?? "A new company"} ${what}`, body, clientId: c?.client_id, link: "/admin/onboarding" },
    );
  } catch {
    // Notifications are best effort; the onboarding list shows the case either way.
  }
}

/** Signup invoices: the payment return page sends the owner back to the wizard instead of Billing. */
export async function isSignupInvoice(invoiceId: number) {
  const rows = await query<{ id: number }>(`SELECT id FROM onboarding_cases WHERE signup_invoice_id = ? LIMIT 1`, [invoiceId]);
  return rows.length > 0;
}
