import { withTransaction } from "../../database/connection.js";
import type { AuthUser } from "../../types/auth.types.js";
import { AppError } from "../../utils/app-error.js";
import { recordAudit } from "../audit/audit.service.js";
import { notifyPayoutDecided } from "../notifications/notification.service.js";
import { getPayoutSettings, lockPayoutSettings, setPayoutMinimum } from "../settings/settings.repository.js";
import { todayIst } from "../timesheets/timesheet.guard.js";
import { eligibility, round2 } from "./earnings.service.js";
import * as repo from "./payout.repository.js";
import type { AccountantBalance, AdminPayouts } from "./payout.types.js";

const rupees = (n: number) => `₹${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

/** Open requests, history, every active accountant's balance, and the headline totals. */
export async function getPayouts(userId?: number): Promise<AdminPayouts> {
  const today = todayIst();
  const { minimum, start_date } = await getPayoutSettings();
  const [requests, history, accountants, unpaid, summary] = await Promise.all([
    repo.listOpenRequests(),
    repo.listHistory(userId),
    repo.listActiveAccountants(),
    repo.unpaidTime(null, start_date, today),
    repo.payoutTotals(today.slice(0, 7)),
  ]);
  const minutesOf = new Map(unpaid.map((u) => [u.user_id, u.minutes]));
  const balances: AccountantBalance[] = accountants.map((a) => {
    const unpaid_minutes = minutesOf.get(a.user_id) ?? 0;
    const unpaid_amount = a.hourly_rate ? round2((unpaid_minutes / 60) * a.hourly_rate) : 0;
    return {
      user_id: a.user_id,
      full_name: a.full_name,
      unpaid_minutes,
      hourly_rate: a.hourly_rate,
      unpaid_amount,
      eligibility: eligibility(a, unpaid_amount, minimum, !!a.open_request),
    };
  });
  return { requests, history, balances, summary, minimum };
}

/** Approves an open request as it was made: the amount, hours and rate stay what the accountant requested. */
export async function approve(actor: AuthUser, id: number) {
  await withTransaction(async (conn) => {
    const p = await repo.findPayout(id, conn);
    if (!p) throw AppError.notFound("Payout");
    if (p.status !== "requested") throw AppError.conflict("Only a requested payout can be approved");
    await repo.approvePayout(id, actor.id, conn);
    await recordAudit(actor, { action: "Payout approved", entityType: "AccountantPayout", entityId: id, details: `${p.email} · ${rupees(p.amount)}` }, conn);
  });
  void notifyPayoutDecided(id, "approved");
}

export async function markPaid(actor: AuthUser, id: number, reference: string | null) {
  await withTransaction(async (conn) => {
    const p = await repo.findPayout(id, conn);
    if (!p) throw AppError.notFound("Payout");
    if (p.status !== "approved") throw AppError.conflict("Approve the payout before marking it paid");
    await repo.markPaid(id, reference, todayIst(), conn);
    await recordAudit(actor, { action: "Payout paid", entityType: "AccountantPayout", entityId: id, details: `${p.email} · ${rupees(p.amount)}` }, conn);
  });
  void notifyPayoutDecided(id, "paid");
}

/** Rejects a requested or approved payout; its time goes back into the accountant's balance. */
export async function reject(actor: AuthUser, id: number, reason: string) {
  await withTransaction(async (conn) => {
    const p = await repo.findPayout(id, conn);
    if (!p) throw AppError.notFound("Payout");
    if (p.status !== "requested" && p.status !== "approved") throw AppError.conflict("Only an open payout can be rejected");
    if (p.period != null) throw AppError.conflict("Old monthly payouts can only be marked paid");
    await repo.rejectPayout(id, reason, actor.id, conn);
    await repo.unstampEntries(id, conn);
    await recordAudit(actor, { action: "Payout rejected", entityType: "AccountantPayout", entityId: id, details: `${p.email} · ${rupees(p.amount)} · ${reason}` }, conn);
  });
  void notifyPayoutDecided(id, "rejected");
}

export async function setMinimum(actor: AuthUser, amount: number) {
  await withTransaction(async (conn) => {
    await lockPayoutSettings(conn);
    const { minimum } = await getPayoutSettings(conn);
    await setPayoutMinimum(amount, conn);
    await recordAudit(actor, { action: "Payout minimum changed", entityType: "AccountantPayout", entityId: "minimum", details: `${rupees(minimum)} → ${rupees(amount)}` }, conn);
  });
}
