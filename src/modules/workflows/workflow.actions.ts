import { execute, queryOne, withTransaction } from "../../database/connection.js";
import { button, escapeHtml, layout, plainText, type EmailContent } from "../../emails/layout.js";
import { sendMail } from "../../utils/mailer.js";
import { requestLabel } from "../../utils/cr.js";
import { activeAssignmentSql } from "../access/client-access.js";
import { recordAudit } from "../audit/audit.service.js";
import { eligibleAssignees } from "../documents/document.repository.js";
import { insertNotifications, type NotificationCategory } from "../notifications/inbox.repository.js";
import { notifyRequestAssigned, notifyTaskAssigned } from "../notifications/notification.service.js";
import { SET_FIELDS, type Module } from "./workflow.catalog.js";
import { fill, placeholderValues, recordPath, type RecordContext, type Recipient } from "./workflow.context.js";
import { builtinRecipientIds, resolveRecipients, type RunEvent, type Skipped } from "./workflow.recipients.js";
import type { Action, MessageAction, SetFieldAction } from "./workflow.validation.js";
import { mirrorTask } from "../project-items/item.sources.js";

export interface ActionOutcome {
  status: "done" | "skipped" | "failed";
  recipients?: { id: number; name: string }[];
  skipped?: Skipped[];
  detail?: string;
  error?: string;
  /** A failure worth trying again (provider down, database busy); permanent ones aren't retried. */
  transient?: boolean;
}

const PLACEHOLDER_SPLIT = /\{\{\s*([^{}]*?)\s*\}\}/;
const CATEGORY: Record<Module, NotificationCategory> = { task: "task", request: "document", filing: "compliance", invoice: "billing" };

/** The in-app notice a recipient gets (same function as the preview, so the preview matches what's sent). */
export function renderInApp(a: Extract<MessageAction, { type: "in_app" }>, ctx: RecordContext, to: Pick<Recipient, "full_name" | "portal">) {
  const values = placeholderValues(ctx, to);
  return { title: fill(a.title, values).slice(0, 200), body: fill(a.body, values).slice(0, 500) || null, link: recordPath(ctx.module, ctx.id, to.portal) };
}

/** The email a recipient gets: the rule's text (values escaped) in the standard layout, with a button to the record. */
export function renderEmail(a: Extract<MessageAction, { type: "email" }>, ctx: RecordContext, to: Pick<Recipient, "full_name" | "portal">): EmailContent {
  const values = placeholderValues(ctx, to);
  const subject = fill(a.subject, values);
  // Escape the rule's own text and each value separately; split() with one capture group alternates text, key, text…
  const html = a.body
    .split(new RegExp(PLACEHOLDER_SPLIT, "g"))
    .map((part, i) => (i % 2 === 0 ? escapeHtml(part) : escapeHtml(values[part] || "—")))
    .join("");
  const paragraphs = html
    .split(/\r?\n\s*\r?\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p style="margin:0 0 14px;font-size:15px;line-height:1.6;color:#1e2a4a">${p.replace(/\r?\n/g, "<br>")}</p>`)
    .join("");
  const text = fill(a.body, values);
  return {
    subject,
    html: layout({ title: subject, preheader: text.slice(0, 120), body: paragraphs + (values.link ? button("Open in Accountanz", values.link) : "") }),
    text: plainText(text, values.link ? `Open in Accountanz: ${values.link}` : null),
  };
}

const errorText = (err: unknown) => ((err instanceof Error ? err.message : String(err)) || "Failed").slice(0, 1000);
const people = (to: Recipient[]) => to.map((r) => ({ id: r.id, name: r.full_name }));

export interface RunInfo {
  runId: number;
  idx: number;
  ruleName: string;
  event: RunEvent | null;
  /** The record's fields when the rule matched. */
  snapshot: Record<string, string | number | null>;
}

export async function runAction(a: Action, ctx: RecordContext, run: RunInfo): Promise<ActionOutcome> {
  try {
    if (a.type === "set_field") return await setField(a, ctx, run);
    const already = await builtinRecipientIds(ctx, run.event, a.type);
    const { to, skipped } = await resolveRecipients(a.recipients, ctx, already);
    if (!to.length) return { status: "skipped", recipients: [], skipped, detail: "Nobody to notify" };
    return a.type === "in_app" ? await sendInApp(a, ctx, run, to, skipped) : await sendEmails(a, ctx, run, to, skipped);
  } catch (err) {
    return { status: "failed", error: errorText(err), transient: true };
  }
}

/** One notice per person per run and action: the event key is unique per person, so a repeat adds nothing. */
async function sendInApp(a: Extract<MessageAction, { type: "in_app" }>, ctx: RecordContext, run: RunInfo, to: Recipient[], skipped: Skipped[]): Promise<ActionOutcome> {
  await insertNotifications(
    to.map((r) => {
      const n = renderInApp(a, ctx, r);
      return { userId: r.id, eventKey: `wf/${run.runId}/${run.idx}`, category: CATEGORY[ctx.module], title: n.title, body: n.body, link: n.link, clientId: ctx.clientId };
    }),
  );
  return { status: "done", recipients: people(to), skipped, detail: `${to.length} notified in the app` };
}

/** Each email goes through the delivery ledger with a key per run, action and person, so a retry never resends one. */
async function sendEmails(a: Extract<MessageAction, { type: "email" }>, ctx: RecordContext, run: RunInfo, to: Recipient[], skipped: Skipped[]): Promise<ActionOutcome> {
  const sent: Recipient[] = [];
  const failed: string[] = [];
  for (const r of to) {
    const res = await sendMail({ to: r.email, ...renderEmail(a, ctx, r), idempotencyKey: `wf/${run.runId}/${run.idx}/${r.email}`, once: true });
    if (res.sent || res.skipped === "already-sent") sent.push(r);
    else if (res.skipped === "unknown") skipped.push({ name: r.full_name, reason: "An earlier attempt may have sent it; not sent again" });
    else failed.push(r.full_name);
  }
  if (failed.length) {
    return { status: "failed", recipients: people(sent), skipped, error: `Email not sent to ${failed.join(", ")}`, transient: true };
  }
  return { status: sent.length ? "done" : "skipped", recipients: people(sent), skipped, detail: `${sent.length} emailed` };
}

// ── Field updates ──

const priorityLabel = (p: unknown) => (typeof p === "string" ? p.replace(/^\w/, (c) => c.toUpperCase()) : "—");
const userName = async (id: number | null) => (id ? ((await queryOne<{ full_name: string }>(`SELECT full_name FROM users WHERE id = ?`, [id]))?.full_name ?? `#${id}`) : "Unassigned");

/** The person an assignee value points to on this client: "user:<id>", or "role:<team role>" (the first with it). */
async function assigneeFor(value: string, clientId: number) {
  if (value.startsWith("user:")) return Number(value.slice(5));
  const row = await queryOne<{ user_id: number }>(
    `SELECT a.user_id FROM assignments a JOIN users u ON u.id = a.user_id AND u.status = 'active'
      WHERE a.client_id = ? AND a.team_role = ? AND ${activeAssignmentSql("a")} ORDER BY a.valid_from, a.id LIMIT 1`,
    [clientId, value.slice(5)],
  );
  return row?.user_id ?? null;
}

/**
 * Changes one allowed field, only if it still has the value it had when the rule matched (someone may have changed it
 * since), and only to someone eligible, as when a person does it. Audited as "Workflow: <rule>". Emits no events.
 */
async function setField(a: SetFieldAction, ctx: RecordContext, run: RunInfo): Promise<ActionOutcome> {
  const spec = SET_FIELDS[ctx.module].find((f) => f.key === a.field);
  if (!spec) return { status: "failed", error: "This field can't be changed by rules" };
  const isTask = ctx.module === "task";
  const column = spec.kind === "priority" ? "priority" : "assignee_id";
  const current = ctx.snapshot[column] ?? null;
  const expected = run.snapshot[column] ?? null;
  const what = isTask ? "task" : "request";

  if (!ctx.open) return { status: "skipped", detail: `The ${what} is closed` };
  if (isTask && ctx.snapshot.status === "submitted") return { status: "skipped", detail: "The task is waiting for review, so it can't be changed" };

  let target: string | number;
  if (spec.kind === "priority") target = a.value;
  else {
    const id = await assigneeFor(a.value, ctx.clientId);
    if (!id) return { status: "skipped", detail: "Nobody on the client's team has that role" };
    const eligible = isTask
      ? Boolean(await queryOne(`SELECT 1 FROM assignments a JOIN users u ON u.id = a.user_id AND u.status = 'active' WHERE a.user_id = ? AND a.client_id = ? AND ${activeAssignmentSql("a")} LIMIT 1`, [id, ctx.clientId]))
      : (await eligibleAssignees(ctx.clientId)).some((p) => p.id === id);
    if (!eligible) return { status: "skipped", detail: `${await userName(id)} can't be assigned: ${isTask ? "they need an active assignment to this client" : "not on this client's team or an admin"}` };
    if (isTask && id === ctx.people.task_reviewer) return { status: "skipped", detail: `${await userName(id)} is the task's reviewer, and nobody reviews their own work` };
    target = id;
  }

  if (current === target) return { status: "done", detail: "Already set" };
  if (current !== expected) return { status: "skipped", detail: "Someone changed it after the rule matched, so it was left alone" };

  const fmt = (v: unknown) => (spec.kind === "priority" ? priorityLabel(v) : userName(v as number | null));
  const before = await fmt(current);
  const after = await fmt(target);
  const table = isTask ? "tasks" : "document_requests";
  const changed = await withTransaction(async (conn) => {
    const guard = isTask ? `status NOT IN ('approved', 'submitted')` : `status = 'open'`;
    const res = await execute(`UPDATE ${table} SET ${column} = ? WHERE id = ? AND ${column} <=> ? AND ${guard}`, [target, ctx.id, expected], conn);
    if (res.affectedRows !== 1) return false;
    if (isTask) await mirrorTask(ctx.id, conn);
    await recordAudit(
      null,
      {
        action: isTask ? "Task updated" : spec.kind === "priority" ? "Request priority changed" : "Request assigned",
        entityType: isTask ? "Task" : "DocumentRequest",
        entityId: ctx.id,
        clientId: ctx.clientId,
        details: `${ctx.label}: ${spec.kind === "priority" ? "priority" : "assignee"} ${before} → ${after}`,
        actorLabel: `Workflow: ${run.ruleName}`,
      },
      conn,
    );
    return true;
  });
  if (!changed) return { status: "skipped", detail: "Someone changed it while the rule ran, so it was left alone" };

  // The new assignee gets the app's usual notice, as when a person reassigns.
  const by = `Workflow: ${run.ruleName}`;
  if (spec.kind === "assignee" && isTask) void notifyTaskAssigned(ctx.id, { id: 0, fullName: by });
  if (spec.kind === "assignee" && !isTask) {
    void notifyRequestAssigned({ requestId: ctx.id, label: requestLabel(ctx.id, String(ctx.values["request.description"] ?? "")), clientId: ctx.clientId, assigneeId: target as number, by, at: run.runId });
  }
  return { status: "done", detail: `${spec.label}: ${before} → ${after}` };
}
