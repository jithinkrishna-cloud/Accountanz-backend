import type { PoolConnection } from "mysql2/promise";
import { AppError } from "../../utils/app-error.js";
import { dayTotal, isMonthLocked } from "./timesheet.repository.js";

/** Most a person can log on one day across tasks and workspace items. */
export const DAY_LIMIT_MINUTES = 24 * 60;

/** Today's date in India (YYYY-MM-DD): staff log time by their local day. */
export const todayIst = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

const fieldError = (field: string, message: string) => new AppError("VALIDATION_ERROR", message, { fieldErrors: { [field]: [message] } });

/**
 * The rules for any task time entry, used when adding time from a task or from the timesheet and when changing an entry:
 * not in the future, not in a month whose payout is already approved or paid, and at most 24 hours in a day.
 */
export async function assertCanLogTime(userId: number, date: string, minutes: number, excludeEntryId: number | null, conn: PoolConnection) {
  if (date > todayIst()) throw fieldError("logged_on", "You can't log time in the future");
  await assertMonthOpen(userId, date, conn);
  const already = await dayTotal(userId, date, excludeEntryId, conn);
  if (already + minutes > DAY_LIMIT_MINUTES) {
    const left = Math.max(0, DAY_LIMIT_MINUTES - already);
    throw fieldError("minutes", `That would be more than 24 hours on ${date}. You can add at most ${Math.floor(left / 60)}h ${left % 60}m more.`);
  }
}

/** Once a month's payout is approved or paid, that month's hours are fixed. */
export async function assertMonthOpen(userId: number, date: string, conn: PoolConnection) {
  if (await isMonthLocked(userId, date.slice(0, 7), conn)) {
    throw AppError.conflict(`Your payout for ${date.slice(0, 7)} is already approved, so time in that month can't be added or changed. Ask an admin if something is wrong.`);
  }
}
