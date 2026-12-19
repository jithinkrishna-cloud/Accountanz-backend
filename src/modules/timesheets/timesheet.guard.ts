import type { PoolConnection } from "mysql2/promise";
import { AppError } from "../../utils/app-error.js";
import { getPayoutSettings } from "../settings/settings.repository.js";
import { dayTotal } from "./timesheet.repository.js";

/** Most a person can log on one day across tasks and workspace items. */
export const DAY_LIMIT_MINUTES = 24 * 60;

/** Today's date in India (YYYY-MM-DD): staff log time by their local day. */
export const todayIst = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

const fieldError = (field: string, message: string) => new AppError("VALIDATION_ERROR", message, { fieldErrors: { [field]: [message] } });

/**
 * The rules for any task time entry, used when adding time from a task or from the timesheet and when changing an entry:
 * not in the future, not before the payout start date (already settled), and at most 24 hours in a day.
 */
export async function assertCanLogTime(userId: number, date: string, minutes: number, excludeEntryId: number | null, conn: PoolConnection) {
  if (date > todayIst()) throw fieldError("logged_on", "You can't log time in the future");
  const { start_date } = await getPayoutSettings(conn);
  if (date < start_date) throw fieldError("logged_on", `Time before ${formatDay(start_date)} is already settled and can't be added.`);
  const already = await dayTotal(userId, date, excludeEntryId, conn);
  if (already + minutes > DAY_LIMIT_MINUTES) {
    const left = Math.max(0, DAY_LIMIT_MINUTES - already);
    throw fieldError("minutes", `That would be more than 24 hours on ${date}. You can add at most ${Math.floor(left / 60)}h ${left % 60}m more.`);
  }
}

/** "2026-12-01" as "1 Dec 2026". */
const formatDay = (date: string) => {
  const [y, m, d] = date.split("-").map(Number);
  return `${d} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][m! - 1]} ${y}`;
};

/** An entry in a payout request, or dated before the payout start date, can't be changed or deleted. */
export async function assertEntryOpen(entry: { payout_id: number | null; date: string }, conn: PoolConnection) {
  if (entry.payout_id != null) throw AppError.conflict("This time is in a payout request, so it can't be changed. Ask an admin if something is wrong.");
  const { start_date } = await getPayoutSettings(conn);
  if (entry.date < start_date) throw AppError.conflict(`Time before ${formatDay(start_date)} is already settled, so it can't be changed.`);
}
