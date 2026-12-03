import { accountantRequestDecidedEmail, accountantRequestedEmail, assignmentEndedEmail } from "../../emails/templates.js";
import { humanize } from "../../utils/format.js";
import type { AuthUser } from "../../types/auth.types.js";
import { AppError } from "../../utils/app-error.js";
import { logger } from "../../utils/logger.js";
import { sendMail } from "../../utils/mailer.js";
import { recordAudit } from "../audit/audit.service.js";
import { createAssignment } from "../assignments/assignment.service.js";
import type { ClientContext } from "../client-portal/client-portal.types.js";
import { listAdminContacts } from "../notifications/notification.repository.js";
import { notifyInApp } from "../notifications/inbox.service.js";
import { queryOne } from "../../database/connection.js";
import * as repo from "./accountant-request.repository.js";
import type { AccountantRequestInput, DecisionInput } from "./accountant-request.validation.js";

const KIND_LABEL: Record<repo.RequestKind, string> = { join_team: "Join our accounting team", one_off: "A one-off piece of work", replace: "Replace someone on our team" };
const roleLabel = (role: string) => humanize(role).toLowerCase();
const replacesError = (message: string) => new AppError("VALIDATION_ERROR", message, { fieldErrors: { replaces_assignment_id: [message] } });

/** Client: every verified accountant, with whether they already work on this company and any open request. */
export const explore = (ctx: ClientContext) => repo.exploreAccountants(ctx.clientId);

export async function exploreOne(ctx: ClientContext, accountantId: number) {
  const [a] = await repo.exploreAccountants(ctx.clientId, accountantId);
  if (!a) throw AppError.notFound("Accountant");
  return a;
}

/**
 * The profile, plus what this accountant has done for this client (the client's own work, never other clients', and
 * still no rate, contact details or performance scores). `with_you` is null when they have never worked on this client.
 */
export async function exploreProfile(ctx: ClientContext, accountantId: number) {
  const a = await exploreOne(ctx, accountantId);
  // A CFO on the account oversees all of its work (as on My Accounting Team), so their numbers cover every task.
  const oversees = a.team_roles.includes("cfo");
  const h = await repo.historyWithClient(ctx.clientId, accountantId, oversees);
  const n = (v: unknown) => Number(v ?? 0);
  const s = h.summary;
  const worked = h.assignments.length > 0;
  return {
    ...a,
    with_you: worked
      ? {
          oversees,
          since: s?.first_day ?? null,
          done_total: n(s?.done_total),
          month_total: n(s?.month_total),
          month_done: n(s?.month_done),
          open_now: n(s?.open_now),
          waiting_review: n(s?.waiting_review),
          open_requests: n(s?.open_requests),
          last_activity: s?.last_activity ?? null,
          recent: h.recent,
          assignments: h.assignments.map((x) => ({ ...x, current: Boolean(x.current) })),
        }
      : null,
  };
}

export const myRequests = (ctx: ClientContext) => repo.clientRequests(ctx.clientId);

/** Client owner asks Accountanz for a specific accountant. One open request per accountant at a time. */
export async function request(actor: AuthUser, ctx: ClientContext, accountantId: number, input: AccountantRequestInput) {
  if (ctx.role !== "owner") throw AppError.forbidden("Only the company owner can request an accountant");
  const a = await exploreOne(ctx, accountantId);
  if (input.kind === "join_team" && a.team_roles.length) throw AppError.conflict(`${a.full_name} is already on your accounting team`);
  if (a.pending_request_id) throw AppError.conflict(`You already have an open request for ${a.full_name}`);

  // Replace: the person being replaced must be on this company's team now, and the newcomer must not already hold that role.
  let replaced: Awaited<ReturnType<typeof repo.activeTeamAssignment>> = null;
  if (input.kind === "replace") {
    replaced = await repo.activeTeamAssignment(ctx.clientId, input.replaces_assignment_id!);
    if (!replaced) throw replacesError("Choose someone who is on your team now");
    if (replaced.user_id === accountantId) throw replacesError(`${a.full_name} can't replace themselves`);
    if (a.team_roles.includes(replaced.team_role)) throw AppError.conflict(`${a.full_name} is already your ${roleLabel(replaced.team_role)}`);
    if (await repo.pendingReplaceFor(replaced.id)) throw AppError.conflict(`You already have an open request to replace ${replaced.full_name}`);
  }

  const id = await repo.insertRequest({ clientId: ctx.clientId, accountantId, requestedBy: actor.id, kind: input.kind, replacesAssignmentId: replaced?.id ?? null, message: input.message, preferredStart: input.preferred_start });
  const kindText = replaced ? `Replace ${replaced.full_name} (${roleLabel(replaced.team_role)})` : KIND_LABEL[input.kind];
  await recordAudit(actor, { action: "Accountant requested", entityType: "AccountantRequest", entityId: id, clientId: ctx.clientId, details: `${a.full_name}: ${kindText}` });

  void (async () => {
    try {
      const admins = await listAdminContacts();
      await notifyInApp(admins.map((x) => x.id), {
        event: `accountant-requested/${id}`,
        category: "admin",
        title: `${ctx.clientName} requested ${a.full_name}`,
        body: `${kindText} · from ${actor.fullName}`,
        clientId: ctx.clientId,
        link: "/admin/accountant-requests",
      });
      for (const admin of admins) {
        const content = accountantRequestedEmail({
          recipientName: admin.full_name,
          clientName: ctx.clientName,
          requester: actor.fullName,
          accountant: a.full_name,
          kind: kindText,
          message: input.message,
          preferredStart: input.preferred_start,
        });
        await sendMail({ to: admin.email, ...content, idempotencyKey: `accountant-requested/${id}/${admin.email}` });
      }
    } catch (err) {
      logger.error({ err }, "Accountant request email failed");
    }
  })();
  return repo.findRequest(id);
}

export async function withdraw(actor: AuthUser, ctx: ClientContext, id: number) {
  const r = await repo.findRequest(id);
  if (!r || r.client_id !== ctx.clientId) throw AppError.notFound("Request");
  if (r.requested_by !== actor.id && ctx.role !== "owner") throw AppError.forbidden("Only the person who asked, or the company owner, can withdraw this");
  if (!(await repo.setStatus(id, "withdrawn", actor.id, null))) throw AppError.conflict("This request has already been answered");
  await recordAudit(actor, { action: "Accountant request withdrawn", entityType: "AccountantRequest", entityId: id, clientId: ctx.clientId, details: r.accountant_name });
  return repo.findRequest(id);
}

// ── Admin ──
export const adminList = (status?: repo.RequestStatus) => repo.adminRequests(status);

export async function decide(actor: AuthUser, id: number, input: DecisionInput) {
  const r = await repo.findRequest(id);
  if (!r) throw AppError.notFound("Request");
  if (r.status !== "pending") throw AppError.conflict("This request has already been answered or withdrawn");
  // Approve and assign: create the assignment first, so a failure (not verified, already on the team in that role)
  // leaves the request waiting rather than approved with nobody assigned.
  // Replace: approving hands over (the same as Assignments → Replace): the old assignment ends, the newcomer starts in the same role.
  const replacing = r.kind === "replace" && input.decision === "approved";
  const replaced = replacing && r.replaces_assignment_id ? await repo.activeTeamAssignment(r.client_id, r.replaces_assignment_id) : null;
  if (replacing && !replaced) {
    throw AppError.conflict(`${r.replaces_name ?? "The person being replaced"} is no longer on ${r.client_name}'s team. Decline this request, or assign ${r.accountant_name} from Assignments.`);
  }
  if (replacing && !input.assign) throw AppError.conflict("A replacement is approved by handing the work over");

  let assignmentId: number | null = null;
  if (input.decision === "approved" && input.assign) {
    const created = await createAssignment(actor, {
      client_id: r.client_id,
      user_id: r.accountant_id,
      team_role: replaced ? (replaced.team_role as typeof input.assign.team_role) : input.assign.team_role,
      valid_from: input.assign.valid_from,
      valid_to: input.assign.valid_to,
      replaces_id: replaced?.id ?? null,
    });
    assignmentId = created.id;
  }
  if (!(await repo.setStatus(id, input.decision, actor.id, input.note))) throw AppError.conflict("This request has already been answered or withdrawn");
  await recordAudit(actor, {
    action: input.decision === "approved" ? "Accountant request approved" : "Accountant request declined",
    entityType: "AccountantRequest",
    entityId: id,
    clientId: r.client_id,
    details: `${r.accountant_name} for ${r.client_name}${input.note ? `: ${input.note}` : ""}`,
  });

  void (async () => {
    try {
      if (!r.requested_by) return;
      const requester = await queryOne<{ email: string; full_name: string }>(`SELECT email, full_name FROM users WHERE id = ? AND status = 'active'`, [r.requested_by]);
      if (!requester) return;
      await notifyInApp([r.requested_by], {
        event: `accountant-request-decided/${id}`,
        category: "admin",
        title: `Your request for ${r.accountant_name} was ${input.decision}`,
        body: input.note ?? `Decided by ${actor.fullName}`,
        clientId: r.client_id,
        link: "/app/team",
      });
      const content = accountantRequestDecidedEmail({
        recipientName: requester.full_name,
        accountant: r.accountant_name,
        decision: input.decision,
        note: input.note,
        decidedBy: actor.fullName,
        replaces: r.kind === "replace" ? r.replaces_name : null,
        handedOver: !!assignmentId,
      });
      await sendMail({ to: requester.email, ...content, idempotencyKey: `accountant-request-decided/${id}` });
    } catch (err) {
      logger.error({ err }, "Accountant request decision email failed");
    }
  })();
  // The person handed over from is told only that their assignment ended: not why, and not what the client wrote.
  if (replaced && assignmentId) {
    void notifyInApp([replaced.email], {
      event: `assignment-ended/${replaced.id}`,
      category: "admin",
      title: `Your assignment on ${r.client_name} has ended`,
      body: humanize(replaced.team_role),
      clientId: r.client_id,
      link: null,
    });
    void sendMail({
      to: replaced.email,
      ...assignmentEndedEmail({ recipientName: replaced.full_name, clientName: r.client_name, role: humanize(replaced.team_role), endedOn: new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }) }),
      idempotencyKey: `assignment-ended/${replaced.id}`,
    }).catch((err: unknown) => logger.error({ err }, "Assignment ended email failed"));
  }
  return { ...(await repo.findRequest(id))!, assignment_id: assignmentId };
}
