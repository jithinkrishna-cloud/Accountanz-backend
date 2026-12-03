import { query } from "../../database/connection.js";
import { activeAssignmentSql } from "../access/client-access.js";
import { eligibleAssignees } from "../documents/document.repository.js";
import { portalOf } from "../notifications/inbox.service.js";
import { ADMIN_ROLES } from "../../types/auth.types.js";
import { COMMON_RECIPIENTS, RECIPIENTS, type Channel } from "./workflow.catalog.js";
import type { RecordContext, Recipient } from "./workflow.context.js";

export interface Skipped {
  name: string;
  reason: string;
}
export interface Resolved {
  to: Recipient[];
  skipped: Skipped[];
}

/** The event a run came from, as the built-in notice check needs it. */
export interface RunEvent {
  type: string;
  actorId: number | null;
  data: Record<string, unknown> | null;
}

const LABELS = new Map<string, string>([...Object.values(RECIPIENTS).flat(), ...COMMON_RECIPIENTS].map((r) => [r.key, r.label]));
const isAdminRole = (role: string) => (ADMIN_ROLES as readonly string[]).includes(role);

/**
 * The people the app's own notice for this event already reached on this channel (spec §6.3): a rule skips them
 * rather than notify them twice. Mirrors the built-in notify functions.
 */
export async function builtinRecipientIds(ctx: RecordContext, ev: RunEvent | null, channel: Channel): Promise<Set<number>> {
  const ids = new Set<number>();
  if (!ev) return ids;
  const add = (id: number | null | undefined) => id && ids.add(id);
  const to = typeof ev.data?.to_status === "string" ? ev.data.to_status : null;
  if (ctx.module === "task") {
    if ((ev.type === "created" || ev.type === "assigned") && ctx.people.task_assignee !== ev.actorId) add(ctx.people.task_assignee);
    if (ev.type === "submitted" || (ev.type === "status_changed" && to === "submitted")) add(ctx.people.task_reviewer);
    if (ev.type === "returned" || ev.type === "approved" || (ev.type === "status_changed" && (to === "returned" || to === "approved"))) add(ctx.people.task_assignee);
  }
  if (ctx.module === "request") {
    if (ev.type === "assigned" && channel === "in_app" && ctx.people.request_assignee !== ev.actorId) add(ctx.people.request_assignee);
    if (ev.type === "fulfilled") add(ctx.people.request_creator);
    if (ev.type === "client_replied") {
      const assignee = ctx.people.request_assignee;
      const onTeam = assignee ? (await eligibleAssignees(ctx.clientId)).some((a) => a.id === assignee) : false;
      if (onTeam) add(assignee);
      else for (const m of await clientTeam(ctx.clientId)) add(m);
    }
  }
  return ids;
}

const clientTeam = async (clientId: number, role?: string) =>
  (
    await query<{ user_id: number }>(
      `SELECT DISTINCT a.user_id FROM assignments a WHERE a.client_id = ? AND ${activeAssignmentSql("a")}${role ? " AND a.team_role = ?" : ""}`,
      role ? [clientId, role] : [clientId],
    )
  ).map((r) => r.user_id);

/**
 * Works out who an action goes to, at run time. Everyone must be active staff who can still see the client; anyone
 * else is skipped with the reason. Someone reached two ways is notified once.
 */
export async function resolveRecipients(tokens: string[], ctx: RecordContext, alreadyNotified: Set<number> = new Set()): Promise<Resolved> {
  const skipped: Skipped[] = [];
  const order: number[] = [];
  const push = (id: number) => !order.includes(id) && order.push(id);

  for (const t of tokens) {
    if (t.startsWith("user:")) push(Number(t.slice(5)));
    else if (t === "admins") (await query<{ id: number }>(`SELECT id FROM users WHERE portal_role IN ('super_admin', 'ops_admin') AND status = 'active' ORDER BY id`)).forEach((u) => push(u.id));
    else if (t === "client_team" || t.startsWith("client_team:")) {
      const members = await clientTeam(ctx.clientId, t.split(":")[1]);
      if (!members.length) skipped.push({ name: LABELS.get(t) ?? t, reason: "Nobody has that role on this client" });
      members.forEach(push);
    } else {
      const id = ctx.people[t as keyof RecordContext["people"]];
      if (id) push(id);
      else skipped.push({ name: LABELS.get(t) ?? t, reason: "Nobody is set on this record" });
    }
  }
  if (!order.length) return { to: [], skipped };

  const users = await query<{ id: number; email: string; full_name: string; portal_role: string; status: string; on_team: number }>(
    `SELECT u.id, u.email, u.full_name, u.portal_role, u.status,
            EXISTS (SELECT 1 FROM assignments a WHERE a.user_id = u.id AND a.client_id = ? AND ${activeAssignmentSql("a")}) AS on_team
       FROM users u WHERE u.id IN (${order.map(() => "?").join(", ")})`,
    [ctx.clientId, ...order],
  );
  const byId = new Map(users.map((u) => [u.id, u]));
  const to: Recipient[] = [];
  for (const id of order) {
    const u = byId.get(id);
    if (!u) {
      skipped.push({ name: `User #${id}`, reason: "No longer exists" });
      continue;
    }
    const portal = portalOf(u.portal_role);
    if (portal === "app") skipped.push({ name: u.full_name, reason: "Client users can't be notified by rules" });
    else if (u.status !== "active") skipped.push({ name: u.full_name, reason: "Not an active user" });
    else if (!isAdminRole(u.portal_role) && !u.on_team) skipped.push({ name: u.full_name, reason: "No longer on this client's team" });
    else if (alreadyNotified.has(u.id)) skipped.push({ name: u.full_name, reason: "Already got the app's built-in notice for this" });
    else to.push({ id: u.id, email: u.email, full_name: u.full_name, portal });
  }
  return { to, skipped };
}
