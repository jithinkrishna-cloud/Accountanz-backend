import { withTransaction } from "../../database/connection.js";
import type { AuthUser } from "../../types/auth.types.js";
import { AppError } from "../../utils/app-error.js";
import { isAdmin } from "../access/client-access.js";
import { recordAudit } from "../audit/audit.service.js";
import { logWork } from "../tasks/task.service.js";
import { assertCanLogTime, assertEntryOpen, todayIst } from "./timesheet.guard.js";
import * as repo from "./timesheet.repository.js";
import type { CreateEntryInput, EffortQuery, UpdateEntryInput, WeekQuery } from "./timesheet.validation.js";

/**
 * Weekly timesheets and effort by client: internal effort tracking only. Nothing here bills a client; task time also
 * feeds the accountant payout run, which is why entries lock once they are in a payout request.
 */

const DAY_MS = 86_400_000;
const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/** The Monday of the week holding this date (weeks run Monday to Sunday). */
export function mondayOf(iso: string) {
  const dow = new Date(`${iso}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  return addDays(iso, -((dow + 6) % 7));
}

export const weekDays = (monday: string) => Array.from({ length: 7 }, (_, i) => addDays(monday, i));

export interface TimesheetRow {
  key: string;
  source: "task" | "workspace";
  ref_id: number;
  ref_key: string | null;
  title: string;
  client_id: number | null;
  client_name: string | null;
  minutes: number[];
  total: number;
  entries: { id: number; logged_on: string; minutes: number; note: string | null; locked: boolean; lock_reason: "payout" | "settled" | null }[];
}

/** Group a week's entries into one row per task or workspace item, with a minutes figure per day. */
export function buildWeek(days: string[], entries: repo.TimeEntryRow[]) {
  const rows = new Map<string, TimesheetRow>();
  for (const e of entries) {
    const key = `${e.source}-${e.ref_id}`;
    let row = rows.get(key);
    if (!row) {
      row = { key, source: e.source, ref_id: e.ref_id, ref_key: e.ref_key, title: e.title, client_id: e.client_id, client_name: e.client_name, minutes: days.map(() => 0), total: 0, entries: [] };
      rows.set(key, row);
    }
    const i = days.indexOf(e.logged_on);
    if (i < 0) continue;
    row.minutes[i]! += Number(e.minutes);
    row.total += Number(e.minutes);
    row.entries.push({ id: e.id, logged_on: e.logged_on, minutes: Number(e.minutes), note: e.note, locked: Boolean(Number(e.locked)), lock_reason: e.lock_reason });
  }
  const list = [...rows.values()].sort(
    (a, b) => (a.client_name ?? "￿").localeCompare(b.client_name ?? "￿") || a.source.localeCompare(b.source) || a.title.localeCompare(b.title),
  );
  const dayTotals = days.map((_, i) => list.reduce((n, r) => n + r.minutes[i]!, 0));
  return { rows: list, day_totals: dayTotals, total: dayTotals.reduce((a, b) => a + b, 0) };
}

/** A person's week. Accountants see their own; admins can open anyone's (read-only: only the person logs their time). */
export async function getWeek(actor: AuthUser, q: WeekQuery) {
  const admin = isAdmin(actor);
  if (!admin && q.user_id && q.user_id !== actor.id) throw AppError.forbidden("You can only see your own timesheet");
  const userId = admin ? q.user_id : actor.id;
  const today = todayIst();
  const monday = mondayOf(q.week ?? today);
  const days = weekDays(monday);
  const person = userId ? await repo.findUser(userId) : null;
  if (userId && !person) throw AppError.notFound("Person");
  const week = person ? buildWeek(days, await repo.entriesForUser(person.id, days[0]!, days[6]!)) : { rows: [], day_totals: days.map(() => 0), total: 0 };
  return {
    week_start: days[0]!,
    week_end: days[6]!,
    days,
    today,
    person: person ? { id: person.id, full_name: person.full_name, email: person.email } : null,
    editable: !!person && person.id === actor.id && !admin,
    ...week,
  };
}

/** Admins: who has a timesheet, with each person's total for the week. */
export async function listPeople(week?: string) {
  const days = weekDays(mondayOf(week ?? todayIst()));
  return (await repo.timesheetPeople(days[0]!, days[6]!)).map((p) => ({ ...p, minutes: Number(p.minutes) }));
}

export const loggableTasks = (actor: AuthUser, q?: string) => repo.loggableTasks(actor.id, q);

/** Effort per client over a date range, split by person and by where the time was logged. */
export async function effortByClient(q: EffortQuery) {
  const rows = await repo.effortByClient(q.from, q.to, q.client_id);
  const clients = new Map<string, { client_id: number | null; client_name: string | null; task_minutes: number; workspace_minutes: number; total: number; people: { user_id: number; full_name: string; task_minutes: number; workspace_minutes: number; total: number }[] }>();
  for (const r of rows) {
    const key = String(r.client_id ?? "none");
    const task = Number(r.task_minutes);
    const ws = Number(r.workspace_minutes);
    let c = clients.get(key);
    if (!c) {
      c = { client_id: r.client_id, client_name: r.client_name, task_minutes: 0, workspace_minutes: 0, total: 0, people: [] };
      clients.set(key, c);
    }
    c.task_minutes += task;
    c.workspace_minutes += ws;
    c.total += task + ws;
    c.people.push({ user_id: r.user_id, full_name: r.full_name, task_minutes: task, workspace_minutes: ws, total: task + ws });
  }
  const list = [...clients.values()];
  for (const c of list) c.people.sort((a, b) => b.total - a.total);
  return { from: q.from, to: q.to, total: list.reduce((n, c) => n + c.total, 0), clients: list };
}

/** Add time from the timesheet: same rules as logging it on the task. */
export async function createEntry(actor: AuthUser, input: CreateEntryInput) {
  await logWork(actor, input.task_id, { minutes: input.minutes, note: input.note, logged_on: input.logged_on });
}

/** Someone else's entry gets the same answer as a missing one. */
async function ownEntry(actor: AuthUser, id: number, conn: Parameters<typeof repo.findEntry>[1]) {
  const entry = await repo.findEntry(id, conn);
  if (!entry || entry.user_id !== actor.id) throw AppError.notFound("Time entry");
  return entry;
}

export async function updateEntry(actor: AuthUser, id: number, input: UpdateEntryInput) {
  await withTransaction(async (conn) => {
    const entry = await ownEntry(actor, id, conn);
    const next = { minutes: input.minutes ?? entry.minutes, note: input.note === undefined ? entry.note : input.note, logged_on: input.logged_on ?? entry.logged_on };
    await assertEntryOpen({ payout_id: entry.payout_id, date: entry.logged_on }, conn);
    await assertCanLogTime(actor.id, next.logged_on, next.minutes, entry.id, conn);
    await repo.updateEntry(id, next, conn);
    const what = [
      next.minutes !== entry.minutes && `${entry.minutes} → ${next.minutes} min`,
      next.logged_on !== entry.logged_on && `${entry.logged_on} → ${next.logged_on}`,
      next.note !== entry.note && "note changed",
    ].filter(Boolean);
    await recordAudit(actor, { action: "Time entry changed", entityType: "Task", entityId: entry.task_id, clientId: entry.client_id, details: `${entry.title}: ${what.join(", ") || "no change"}` }, conn);
  });
}

export async function deleteEntry(actor: AuthUser, id: number) {
  await withTransaction(async (conn) => {
    const entry = await ownEntry(actor, id, conn);
    await assertEntryOpen({ payout_id: entry.payout_id, date: entry.logged_on }, conn);
    await repo.deleteEntry(id, conn);
    await recordAudit(actor, { action: "Time entry deleted", entityType: "Task", entityId: entry.task_id, clientId: entry.client_id, details: `${entry.title}: ${entry.minutes} min on ${entry.logged_on}` }, conn);
  });
}
