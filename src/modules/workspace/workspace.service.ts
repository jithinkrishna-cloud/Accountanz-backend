import type { AuthUser } from "../../types/auth.types.js";
import { AppError } from "../../utils/app-error.js";
import { clientScope, isClientReviewer, requireClientAccess } from "../access/client-access.js";
import { assessChecklist, recentPeriods, setStatus as setClosingStatus } from "../closing/closing.service.js";
import { checklist as closingChecklist, currentStatus } from "../closing/closing.repository.js";
import { withTransaction } from "../../database/connection.js";
import * as repo from "./workspace.repository.js";

/** The repository substitutes "{c}" with each query's client column. */
const scopeOf = (actor: AuthUser) => clientScope(actor, "{c}");
const thisPeriod = () => recentPeriods(new Date(), 1)[0]!;

/**
 * The caller's client scope, narrowed to one client when the team portal has one selected. A client the caller
 * can't access is "not found", as everywhere else.
 */
async function scopeFor(actor: AuthUser, clientId?: number) {
  const scope = scopeOf(actor);
  if (!clientId) return scope;
  await requireClientAccess(actor, clientId);
  return { sql: `(${scope.sql}) AND {c} = ?`, params: [...scope.params, clientId] };
}

export async function dashboard(actor: AuthUser, clientId?: number) {
  const scope = await scopeFor(actor, clientId);
  const period = thisPeriod();
  const [tasks, queue, activity, meetings, clients] = await Promise.all([
    repo.taskCounts(actor.id, clientId),
    repo.myOpenTasks(actor.id, 8, clientId),
    repo.clientActivity(scope),
    repo.upcomingMeetings(scope, 5),
    repo.myClients(actor.id, scope, period),
  ]);
  const n = (v: unknown) => Number(v ?? 0);
  return {
    period,
    counts: {
      clients: clients.length,
      assigned: n(tasks.assigned),
      overdue: n(tasks.overdue),
      returned: n(tasks.returned),
      to_review: n(tasks.to_review),
      due_week: n(tasks.due_week),
      due_today: n(tasks.due_today),
      open_requests: n(activity.open_requests),
      pending_approvals: n(activity.pending_approvals),
      awaiting_reply: n(activity.awaiting_reply),
      draft_reports: n(activity.draft_reports),
    },
    queue,
    meetings,
  };
}

export const myClients = (actor: AuthUser) => repo.myClients(actor.id, scopeOf(actor), thisPeriod());
export const clientOptions = (actor: AuthUser) => repo.clientOptions(scopeOf(actor));

export async function clientOverview(actor: AuthUser, clientId: number) {
  await requireClientAccess(actor, clientId);
  const [client, engagement, team, contacts, summary] = await Promise.all([
    repo.clientFacts(clientId),
    repo.activeEngagement(clientId),
    repo.clientTeam(clientId),
    repo.clientContacts(clientId),
    repo.myClients(actor.id, { sql: "{c} = ?", params: [clientId] }, thisPeriod()),
  ]);
  if (!client) throw AppError.notFound("Client");
  return {
    client,
    engagement: engagement && { ...engagement, services: engagement.services ? engagement.services.split("||") : [] },
    team,
    contacts,
    summary: summary[0] ?? null,
    can_review: await isClientReviewer(actor, clientId),
  };
}

/** Each client's month-end checklist, judged by the closing module's readiness rule. */
export async function checklist(actor: AuthUser, period = thisPeriod()) {
  const rows = await closingChecklist(scopeOf(actor), period);
  const items = await Promise.all(
    rows.map(async (r) => ({
      client_id: r.client_id,
      client_name: r.client_name,
      closing_status: r.closing_status,
      ready_override: r.ready_override,
      ...assessChecklist(r),
      can_review: await isClientReviewer(actor, r.client_id),
    })),
  );
  return { period, periods: recentPeriods(), items };
}

/**
 * A reviewer on the client marks the period ready for closing (or takes it back). Closing and reopening a closed
 * period stay with admins in Month-End Closing, so a closed month can't be reopened from here.
 */
export async function setReadiness(actor: AuthUser, clientId: number, period: string, status: "open" | "ready", reason?: string) {
  await requireClientAccess(actor, clientId);
  if (!(await isClientReviewer(actor, clientId))) throw AppError.forbidden("Only a reviewer on this client can mark the month ready");
  const before = await withTransaction(async (conn) => (await currentStatus(clientId, period, conn))?.status ?? "open");
  if (before === "closed") throw AppError.conflict("This month is closed. Ask an admin to reopen it.");
  await setClosingStatus(actor, clientId, period, status, reason);
  return checklist(actor, period);
}

const DUE_ORDER = { overdue: 0, today: 1, upcoming: 2, none: 3 } as const;

/**
 * "Everything on my plate": the signed-in person's accounting tasks and Workspace items in one read-only list,
 * most urgent first (overdue, due today, then by due date; undated last). Only work assigned to them.
 */
export async function myPlate(actor: AuthUser, clientId?: number) {
  const rows = await repo.myPlate(actor.id, await scopeFor(actor, clientId), clientId);
  return rows
    .map((r) => ({ ...r, id: Number(r.id) }))
    .sort((a, b) => DUE_ORDER[a.due_state] - DUE_ORDER[b.due_state] || (a.due_date ?? "").localeCompare(b.due_date ?? "") || String(a.added_at).localeCompare(String(b.added_at)));
}
