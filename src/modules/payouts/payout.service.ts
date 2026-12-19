import { withTransaction } from "../../database/connection.js";
import type { AuthUser } from "../../types/auth.types.js";
import { AppError } from "../../utils/app-error.js";
import { recordAudit } from "../audit/audit.service.js";
import { todayIst } from "../timesheets/timesheet.guard.js";
import * as repo from "./payout.repository.js";
import type { RunResult } from "./payout.types.js";

const round2 = (n: number) => Math.round(n * 100) / 100;

export async function getPayouts(period: string) {
  const [items, summary] = await Promise.all([repo.listPayouts(period), repo.payoutSummary(period)]);
  return { items, summary };
}

/** Why an accountant's logged time can't become a payout yet, or null when it can. */
function blocker(l: repo.LoggedTime): "unverified" | "no_rate" | null {
  if (l.verification_status !== "verified") return "unverified";
  if (!l.hourly_rate || l.hourly_rate <= 0) return "no_rate";
  return null;
}

/** A month can be approved only once it has ended (India time): approving locks its hours. */
const monthEnded = (period: string) => period < todayIst().slice(0, 7);

/**
 * Builds the period's payout run from logged task and workspace hours × each accountant's hourly rate.
 * New accountants get a draft; existing drafts are refreshed with the latest hours and rate; approved or paid payouts
 * are never changed. Accountants who aren't verified or have no hourly rate are skipped and listed in the result, and
 * a draft that no longer applies (time removed, verification or rate gone) is removed so it doesn't count as payable.
 */
export async function generateRun(actor: AuthUser, period: string): Promise<RunResult> {
  return withTransaction(async (conn) => {
    const logged = await repo.loggedMinutesByAccountant(period, conn);
    const existing = new Map((await repo.existingPayouts(period, conn)).map((p) => [p.user_id, p]));
    let created = 0;
    let refreshed = 0;
    const skippedUnverified: string[] = [];
    const skippedNoRate: string[] = [];
    const removed: string[] = [];
    const kept = new Set<number>();

    for (const l of logged) {
      const why = blocker(l);
      if (why === "unverified") skippedUnverified.push(l.full_name);
      if (why === "no_rate") skippedNoRate.push(l.full_name);
      if (why || l.minutes <= 0) continue;
      kept.add(l.user_id);
      const rate = l.hourly_rate!;
      const amount = round2((l.minutes / 60) * rate);
      const current = existing.get(l.user_id);
      if (!current) {
        await repo.insertPayout({ userId: l.user_id, period, minutes: l.minutes, rate, amount }, conn);
        created++;
      } else if (current.status === "draft") {
        await repo.refreshDraft(current.id, l.minutes, rate, amount, conn);
        refreshed++;
      }
    }

    for (const p of existing.values()) {
      if (p.status === "draft" && !kept.has(p.user_id)) {
        await repo.deleteDraft(p.id, conn);
        removed.push(p.full_name);
      }
    }

    const payable = Number(await repo.payableTotal(period, conn));
    const notes = [
      skippedUnverified.length ? ` Skipped (not verified): ${skippedUnverified.join(", ")}.` : "",
      skippedNoRate.length ? ` Skipped (no hourly rate): ${skippedNoRate.join(", ")}.` : "",
      removed.length ? ` Drafts removed: ${removed.join(", ")}.` : "",
    ].join("");
    await recordAudit(
      actor,
      {
        action: "Payout run generated",
        entityType: "AccountantPayout",
        entityId: period,
        details: `${period}: ${created} new, ${refreshed} refreshed, ₹${payable.toFixed(2)} payable.${notes}`,
      },
      conn,
    );
    return { period, created, refreshed, payable, skipped_unverified: skippedUnverified, skipped_no_rate: skippedNoRate, removed };
  });
}

/**
 * Approves a draft for a month that has ended. The hours and rate are read again at this moment, so time logged after
 * the run was generated is paid too; approving then locks that month's time for the accountant.
 */
export async function approve(actor: AuthUser, id: number) {
  await withTransaction(async (conn) => {
    const p = await repo.findPayout(id, conn);
    if (!p) throw AppError.notFound("Payout");
    if (p.status !== "draft") throw AppError.conflict("Only draft payouts can be approved");
    if (!monthEnded(p.period)) throw AppError.conflict(`${p.period} hasn't ended yet. Approve its payouts from the 1st of next month, so no time is locked out.`);
    const [live] = await repo.loggedMinutesByAccountant(p.period, conn, p.user_id);
    if (!live || live.minutes <= 0) throw AppError.conflict(`${p.full_name} has no time logged for ${p.period} any more. Generate the run again to clear this draft.`);
    const why = blocker(live);
    if (why === "unverified") throw AppError.conflict(`${p.full_name} isn't verified yet. Verify them in Accountants before approving the payout.`);
    if (why === "no_rate") throw AppError.conflict(`${p.full_name} has no hourly rate. Set one in Accountants before approving the payout.`);
    const rate = live.hourly_rate!;
    const amount = round2((live.minutes / 60) * rate);
    await repo.refreshDraft(id, live.minutes, rate, amount, conn);
    await repo.approvePayout(id, actor.id, conn);
    const changed = live.minutes !== p.minutes || rate !== p.hourly_rate ? ` (updated from ₹${p.amount.toFixed(2)})` : "";
    await recordAudit(actor, { action: "Payout approved", entityType: "AccountantPayout", entityId: id, details: `${p.email} · ${p.period} · ₹${amount.toFixed(2)}${changed}` }, conn);
  });
}

export async function markPaid(actor: AuthUser, id: number, reference: string | null) {
  await withTransaction(async (conn) => {
    const p = await repo.findPayout(id, conn);
    if (!p) throw AppError.notFound("Payout");
    if (p.status !== "approved") throw AppError.conflict("Approve the payout before marking it paid");
    await repo.markPaid(id, reference, conn);
    await recordAudit(actor, { action: "Payout paid", entityType: "AccountantPayout", entityId: id, details: `${p.email} · ${p.period} · ₹${p.amount.toFixed(2)}` }, conn);
  });
}
