import { withTransaction } from "../../database/connection.js";
import type { AuthUser } from "../../types/auth.types.js";
import { AppError } from "../../utils/app-error.js";
import { recordAudit } from "../audit/audit.service.js";
import { notifyPayoutRequested } from "../notifications/notification.service.js";
import { getPayoutSettings } from "../settings/settings.repository.js";
import { todayIst } from "../timesheets/timesheet.guard.js";
import * as repo from "./payout.repository.js";
import type { Eligibility, MyEarnings, PayoutRow } from "./payout.types.js";

export const round2 = (n: number) => Math.round(n * 100) / 100;
const rupees = (n: number) => `₹${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

/** Why an accountant can't request a payout right now, in the order they should fix it; null reason when they can. */
export function eligibility(p: repo.EarningsProfile | null, amount: number, minimum: number, openRequest: boolean): Eligibility {
  const no = (reason: string): Eligibility => ({ can_request: false, reason });
  if (p?.verification_status !== "verified") return no("Not verified yet");
  if (!p.hourly_rate || p.hourly_rate <= 0) return no("No hourly rate set");
  if (!p.bank_account_number?.trim()) return no("Add your bank details in your profile");
  if (openRequest) return no("You already have a request open");
  if (amount < minimum) return no(`${rupees(round2(minimum - amount))} more to go`);
  return { can_request: true, reason: null };
}

/** The accountant's unpaid balance (time from the start date through today with no payout), history and whether they can request. */
export async function getMyEarnings(userId: number): Promise<MyEarnings> {
  const { minimum, start_date } = await getPayoutSettings();
  const [profile, unpaid, open, paid_total, history] = await Promise.all([
    repo.findEarningsProfile(userId),
    repo.unpaidTime([userId], start_date, todayIst()),
    repo.hasOpenRequest(userId),
    repo.paidTotal(userId),
    repo.listMyPayouts(userId),
  ]);
  if (!profile) throw AppError.forbidden("Payouts are for accountants only");
  const unpaid_minutes = unpaid[0]?.minutes ?? 0;
  const rate = profile.hourly_rate;
  const unpaid_amount = rate ? round2((unpaid_minutes / 60) * rate) : 0;
  return { unpaid_minutes, hourly_rate: rate, unpaid_amount, minimum, paid_total, eligibility: eligibility(profile, unpaid_amount, minimum, open), history };
}

/** Turns the whole unpaid balance into a payout request and locks that time. One open request at a time. */
export async function requestPayout(actor: AuthUser): Promise<PayoutRow> {
  const today = todayIst();
  const id = await withTransaction(async (conn) => {
    // Locking the profile row makes two simultaneous requests from one accountant take turns.
    const profile = await repo.findEarningsProfile(actor.id, conn);
    if (!profile) throw AppError.forbidden("Payouts are for accountants only");
    const { minimum, start_date } = await getPayoutSettings(conn);
    const [unpaid] = await repo.unpaidTime([actor.id], start_date, today, conn);
    const minutes = unpaid?.minutes ?? 0;
    const rate = profile.hourly_rate ?? 0;
    const amount = rate ? round2((minutes / 60) * rate) : 0;
    const check = eligibility(profile, amount, minimum, await repo.hasOpenRequest(actor.id, conn));
    if (!check.can_request) throw AppError.conflict(check.reason!);
    if (minutes <= 0) throw AppError.conflict("You have no unpaid time to request");

    const payoutId = await repo.insertRequest({ userId: actor.id, minutes, rate, amount, coversTo: today }, conn);
    const stamped = await repo.stampEntries(actor.id, payoutId, start_date, today, conn);
    if (stamped !== minutes) throw AppError.conflict("Your time changed while requesting. Please try again.");
    await recordAudit(actor, { action: "Payout requested", entityType: "AccountantPayout", entityId: payoutId, details: `${actor.email} · ${minutes} min · ${rupees(amount)}` }, conn);
    return payoutId;
  });
  void notifyPayoutRequested(id);
  return (await repo.findPayout(id))!;
}

/** The owner takes back an open request: its time is unlocked and goes back into their balance. */
export async function withdrawRequest(actor: AuthUser, id: number): Promise<void> {
  await withTransaction(async (conn) => {
    const p = await repo.findPayout(id, conn);
    if (!p || p.user_id !== actor.id) throw AppError.notFound("Payout");
    if (p.status !== "requested") throw AppError.conflict("Only an open request can be withdrawn");
    await repo.markWithdrawn(id, conn);
    await repo.unstampEntries(id, conn);
    await recordAudit(actor, { action: "Payout request withdrawn", entityType: "AccountantPayout", entityId: id, details: `${actor.email} · ${rupees(p.amount)}` }, conn);
  });
}
