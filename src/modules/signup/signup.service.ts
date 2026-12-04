import type { PoolConnection } from "mysql2/promise";
import { execute, queryOne, withTransaction } from "../../database/connection.js";
import type { AuthUser } from "../../types/auth.types.js";
import { AppError } from "../../utils/app-error.js";
import { recordAudit } from "../audit/audit.service.js";
import * as clientRepo from "../clients/client.repository.js";
import type { ClientContext } from "../client-portal/client-portal.types.js";
import { choosePackage as choosePortalPackage } from "../client-portal/client-portal.service.js";
import * as engagementRepo from "../engagements/engagement.repository.js";
import { issueInvoice } from "../invoices/invoice.repository.js";
import { notifyCompanyRegistered } from "../notifications/notification.service.js";
import { listPackages } from "../packages/package.repository.js";
import { startInvoicePayment } from "../payments/easebuzz/easebuzz.service.js";
import { notifyAdmins } from "./signup.payment.js";
import { INVOICE_BAND_VOLUME, type SignupAnswers, type SignupProfile } from "./signup.validation.js";

const CYCLE_MONTHS = { monthly: 1, quarterly: 3, yearly: 12 } as const;
const round2 = (n: number) => Math.round(n * 100) / 100;

interface SignupCase {
  id: number;
  client_id: number;
  stage: string;
  signup_profile: SignupProfile | string | null;
  signup_step: number | null;
  signup_invoice_id: number | null;
  signup_completed_at: string | null;
  created_at: string;
}

const parseProfile = (p: SignupCase["signup_profile"]): SignupProfile => (typeof p === "string" ? (JSON.parse(p) as SignupProfile) : (p ?? {}));
const reference = (c: Pick<SignupCase, "id" | "created_at">) => `ACZ-${new Date(c.created_at).getFullYear()}-${String(c.id).padStart(5, "0")}`;

async function signupCase(clientId: number, conn?: PoolConnection, lock = false) {
  const c = await queryOne<SignupCase>(
    `SELECT id, client_id, stage, signup_profile, signup_step, signup_invoice_id, signup_completed_at, created_at
       FROM onboarding_cases WHERE client_id = ? AND signup_step IS NOT NULL ORDER BY id DESC LIMIT 1 ${lock ? "FOR UPDATE" : ""}`,
    [clientId],
    conn,
  );
  if (!c) throw AppError.notFound("Signup");
  return c;
}

/** True while the owner hasn't finished the signup wizard: the portal sends them back to it. */
export async function signupPending(clientId: number) {
  const row = await queryOne<{ id: number }>(
    `SELECT id FROM onboarding_cases WHERE client_id = ? AND signup_step IS NOT NULL AND signup_completed_at IS NULL ORDER BY id DESC LIMIT 1`,
    [clientId],
  );
  return Boolean(row);
}

const assertOwner = (ctx: ClientContext) => {
  if (ctx.role !== "owner") throw AppError.forbidden("Only the company owner can complete the signup");
};

/**
 * The package that fits the answers: the smallest for a small business (under 200 invoices a month, no staff),
 * otherwise the next one up. Packages are compared by price.
 */
function recommend(packages: { id: number; monthly_fee: number }[], profile: SignupProfile) {
  if (!packages.length) return null;
  const byPrice = [...packages].sort((a, b) => a.monthly_fee - b.monthly_fee);
  const small = (profile.invoices_per_month === "under_50" || profile.invoices_per_month === "50_200") && (profile.employees ?? "none") === "none";
  return (small ? byPrice[0] : byPrice[Math.min(1, byPrice.length - 1)])!.id;
}

/** Everything the wizard shows: answers so far, packages with a recommendation, the itemised quote and any invoice. */
export async function getSignup(ctx: ClientContext) {
  const c = await signupCase(ctx.clientId);
  const profile = parseProfile(c.signup_profile);
  const [client, all, terms, settings, invoice] = await Promise.all([
    clientRepo.findClientById(ctx.clientId),
    listPackages(),
    engagementRepo.findOpenTerms(ctx.clientId),
    queryOne<{ gst_rate: number | null }>(`SELECT gst_rate FROM app_settings WHERE id = 1`),
    c.signup_invoice_id
      ? queryOne<{ id: number; invoice_number: string; status: string; total: number; balance: number }>(
          `SELECT i.id, i.invoice_number, i.status, i.total,
                  i.total - COALESCE((SELECT SUM(amount) FROM service_payments WHERE invoice_id = i.id), 0) AS balance
             FROM service_invoices i WHERE i.id = ?`,
          [c.signup_invoice_id],
        )
      : null,
  ]);
  const packages = all
    .filter((p) => p.is_active)
    .map((p) => ({ ...p, monthly_fee: Number(p.monthly_fee) }))
    .sort((a, b) => a.monthly_fee - b.monthly_fee);
  const gstRate = Number(settings?.gst_rate ?? 18);
  const chosen = terms && packages.find((p) => p.id === terms.package_id);

  let quote = null;
  if (terms && chosen) {
    const months = CYCLE_MONTHS[chosen.billing_cycle];
    const amount = round2(terms.monthly_fee * months);
    const gst = round2((amount * gstRate) / 100);
    quote = {
      package_id: chosen.id,
      package_name: chosen.name,
      monthly_fee: terms.monthly_fee,
      billing_cycle: chosen.billing_cycle,
      months,
      amount,
      gst_rate: gstRate,
      gst_amount: gst,
      total: round2(amount + gst),
      included: chosen.services.map((s) => s.name),
      scope_notes: chosen.scope_notes,
      backlog_months: profile.backlog_months ?? 0,
    };
  }

  return {
    reference: reference(c),
    step: c.signup_step ?? 2,
    completed: Boolean(c.signup_completed_at),
    stage: c.stage,
    company: {
      legal_name: profile.named ? client?.legal_name ?? null : null,
      business_type: client?.business_type ?? null,
      state: client?.state ?? null,
      gstin: client?.gstin ?? null,
      pan: client?.pan ?? null,
      accounting_software: client?.accounting_software ?? "none",
    },
    profile: { ...profile, named: undefined },
    packages: packages.map(({ id, name, description, monthly_fee, billing_cycle, scope_notes, team_roles, services }) => ({
      id,
      name,
      description,
      monthly_fee,
      billing_cycle,
      scope_notes,
      team_roles,
      services: services.map((s) => s.name),
    })),
    recommended_package_id: recommend(packages, profile),
    quote,
    invoice: invoice ? { ...invoice, total: Number(invoice.total), balance: Number(invoice.balance) } : null,
  };
}

/** Saves one step's answers: company fields go on the client, the rest on the onboarding case. */
export async function saveAnswers(actor: AuthUser, ctx: ClientContext, input: SignupAnswers) {
  assertOwner(ctx);
  const { step, business_type, legal_name, state, gstin, pan, accounting_software, ...rest } = input;
  let notifyCaseId: number | null = null;

  await withTransaction(async (conn) => {
    const c = await signupCase(ctx.clientId, conn, true);
    if (c.signup_completed_at) throw AppError.conflict("Your signup is already complete. Update your details from Business Profile.");
    const profile = parseProfile(c.signup_profile);

    if (gstin) {
      const other = await clientRepo.findClientByGstin(gstin);
      if (other && other.id !== ctx.clientId) {
        const message = "Another company already uses this GSTIN";
        throw new AppError("CONFLICT", message, { fieldErrors: { gstin: [message] } });
      }
    }
    const clientFields = Object.fromEntries(
      Object.entries({ business_type, legal_name, state, gstin, pan, accounting_software }).filter(([, v]) => v !== undefined),
    );
    if (Object.keys(clientFields).length) {
      await clientRepo.updateClient(ctx.clientId, clientFields as never, conn);
      if (gstin !== undefined || pan !== undefined) await clientRepo.mirrorRegistrationToTax(ctx.clientId, pan, gstin, conn);
    }

    const next: SignupProfile = { ...profile };
    for (const [k, v] of Object.entries(rest)) if (v !== undefined) (next as Record<string, unknown>)[k] = v;
    if (legal_name && !profile.named) {
      next.named = true;
      notifyCaseId = c.id;
    }
    const volume = next.invoices_per_month ? INVOICE_BAND_VOLUME[next.invoices_per_month] : null;
    await execute(
      `UPDATE onboarding_cases
          SET signup_profile = ?, signup_step = GREATEST(COALESCE(signup_step, 0), ?),
              monthly_transaction_volume = COALESCE(?, monthly_transaction_volume)
        WHERE id = ?`,
      [JSON.stringify(next), step, volume, c.id],
      conn,
    );
    if (legal_name) await recordAudit(actor, { action: "Company named", entityType: "OnboardingCase", entityId: c.id, clientId: ctx.clientId, details: legal_name }, conn);
  });

  if (notifyCaseId) void notifyCompanyRegistered(notifyCaseId);
  return getSignup(ctx);
}

/** Cancels an unpaid invoice from an earlier package choice, so only the current choice can be paid. */
async function dropUnpaidInvoice(c: SignupCase, conn: PoolConnection) {
  if (!c.signup_invoice_id) return;
  const inv = await queryOne<{ status: string; paid: number }>(
    `SELECT status, COALESCE((SELECT SUM(amount) FROM service_payments WHERE invoice_id = i.id), 0) AS paid FROM service_invoices i WHERE id = ? FOR UPDATE`,
    [c.signup_invoice_id],
    conn,
  );
  if (inv && Number(inv.paid) > 0) throw AppError.conflict("You've already paid for your package. Message us to change it.");
  if (inv && inv.status !== "cancelled") await execute(`UPDATE service_invoices SET status = 'cancelled' WHERE id = ?`, [c.signup_invoice_id], conn);
  await execute(`UPDATE onboarding_cases SET signup_invoice_id = NULL WHERE id = ?`, [c.id], conn);
}

/** Step 6: the owner picks a package (a draft engagement, as when choosing from the catalogue in the portal). */
export async function choosePackage(actor: AuthUser, ctx: ClientContext, packageId: number) {
  assertOwner(ctx);
  await withTransaction(async (conn) => {
    const c = await signupCase(ctx.clientId, conn, true);
    if (c.signup_completed_at && c.stage === "accepted") throw AppError.conflict("Your package is already confirmed. Request a change from Packages.");
    const terms = await engagementRepo.findOpenTerms(ctx.clientId, conn);
    if (terms?.package_id !== packageId) await dropUnpaidInvoice(c, conn);
    await execute(`UPDATE onboarding_cases SET signup_step = GREATEST(COALESCE(signup_step, 0), 7) WHERE id = ?`, [c.id], conn);
  });
  await choosePortalPackage(actor, ctx, packageId);
  return getSignup(ctx);
}

/**
 * Step 8, pay now: raises the first invoice (one billing period plus GST, from the chosen package) once, then
 * sends the owner to Easebuzz. Payment confirms the package (see completePaidSignup).
 */
export async function pay(actor: AuthUser, ctx: ClientContext) {
  assertOwner(ctx);
  const invoiceId = await withTransaction(async (conn) => {
    const c = await signupCase(ctx.clientId, conn, true);
    if (c.stage === "accepted") throw AppError.conflict("Your package is already confirmed");
    const terms = await engagementRepo.findOpenTerms(ctx.clientId, conn);
    if (!terms) throw new AppError("VALIDATION_ERROR", "Choose a package first");
    if (terms.status !== "draft") throw AppError.conflict("Your team has already sent you an agreement. Accept it from Packages.");
    if (c.signup_invoice_id) {
      const inv = await queryOne<{ status: string }>(`SELECT status FROM service_invoices WHERE id = ?`, [c.signup_invoice_id], conn);
      if (inv && (inv.status === "issued" || inv.status === "overdue")) return c.signup_invoice_id;
      if (inv?.status === "paid") throw AppError.conflict("This invoice is already paid");
    }
    const inv = await issueInvoice(terms.id, conn);
    await execute(`UPDATE onboarding_cases SET signup_invoice_id = ?, signup_step = GREATEST(COALESCE(signup_step, 0), 8) WHERE id = ?`, [inv.id, c.id], conn);
    await recordAudit(actor, { action: "Invoice issued", entityType: "ServiceInvoice", entityId: inv.id, clientId: ctx.clientId, details: `${inv.invoice_number} · signup payment for ${terms.package_name} · ₹${inv.total.toFixed(2)}` }, conn);
    return inv.id;
  });
  return startInvoicePayment(actor, ctx.clientId, invoiceId);
}

/** Step 8, talk to us first: the signup ends here and the usual assessment and proposal follow. */
export async function talkToUs(actor: AuthUser, ctx: ClientContext, message: string | null | undefined) {
  assertOwner(ctx);
  const caseId = await withTransaction(async (conn) => {
    const c = await signupCase(ctx.clientId, conn, true);
    await execute(`UPDATE onboarding_cases SET signup_completed_at = COALESCE(signup_completed_at, UTC_TIMESTAMP()), signup_step = 9 WHERE id = ?`, [c.id], conn);
    await recordAudit(actor, { action: "Signup completed", entityType: "OnboardingCase", entityId: c.id, clientId: ctx.clientId, details: `Asked to talk before paying${message ? `: ${message}` : ""}` }, conn);
    return c.id;
  });
  void notifyAdmins(caseId, "wants to talk before paying", message ?? "Call them to confirm scope, then send a proposal.");
  return getSignup(ctx);
}

/** Leaves the wizard after the documents step (or skipping it). */
export async function finish(actor: AuthUser, ctx: ClientContext) {
  assertOwner(ctx);
  await execute(`UPDATE onboarding_cases SET signup_completed_at = COALESCE(signup_completed_at, UTC_TIMESTAMP()), signup_step = 9 WHERE client_id = ? AND signup_step IS NOT NULL`, [ctx.clientId]);
  return { ok: true };
}

