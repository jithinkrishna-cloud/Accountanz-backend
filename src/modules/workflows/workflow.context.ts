import { query, queryOne, type Executor as Db } from "../../database/connection.js";
import { escapeHtml } from "../../emails/layout.js";
import { env } from "../../config/env.js";
import { activeAssignmentSql } from "../access/client-access.js";
import { RULE_BY_CODE } from "../compliance/compliance.rules.js";
import type { Portal } from "../notifications/inbox.service.js";
import { crNumber } from "../../utils/cr.js";
import { TASK_STATUS_LABELS, type Module } from "./workflow.catalog.js";
import type { Condition } from "./workflow.validation.js";

/**
 * A record as a rule sees it: the fields conditions test, the values placeholders show, and the people recipients
 * are worked out from. Loaded when the rule runs, so it is the record as it is now.
 */
export interface RecordContext {
  module: Module;
  id: number;
  clientId: number;
  clientName: string;
  /** Still open (task not approved, request open, filing not filed, invoice unpaid). */
  open: boolean;
  dueDate: string | null;
  /** Condition values by field key. */
  fields: Record<string, string | number | boolean | null | string[]>;
  /** Placeholder values (without the recipient and link ones). */
  values: Record<string, string>;
  /** People by recipient kind. */
  people: { task_assignee?: number | null; task_reviewer?: number | null; request_assignee?: number | null; request_creator?: number | null; filing_owner?: number | null };
  /** What a field update compares against: the value when the rule matched. */
  snapshot: Record<string, string | number | null>;
  /** A short name for the log, e.g. "CR-10042 · Bank statements". */
  label: string;
}

/** India today, YYYY-MM-DD. */
export const istToday = (now = new Date()) => now.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
const dmy = (d: string | null) => (d ? `${d.slice(8, 10)}-${d.slice(5, 7)}-${d.slice(0, 4)}` : "");
const monthName = (p: string | null) => {
  if (!p || !/^\d{4}-\d{2}$/.test(p)) return p ?? "";
  return new Date(`${p}-01T00:00:00Z`).toLocaleDateString("en-IN", { month: "short", year: "numeric", timeZone: "UTC" });
};
const label = (s: string) => s.replaceAll("_", " ").replace(/^\w/, (c) => c.toUpperCase());
const inr = (n: number) => `₹${n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function dueValues(due: string | null, today: string) {
  if (!due) return { days_left: "", days_overdue: "" };
  const d = daysBetween(today, due);
  return { days_left: String(Math.max(d, 0)), days_overdue: String(Math.max(-d, 0)) };
}

async function loadTask(id: number, db?: Db): Promise<RecordContext | null> {
  const t = await queryOne<{
    id: number; client_id: number; client_name: string; client_status: string; title: string; period: string; due_date: string | null; status: string; priority: string;
    assignee_id: number | null; assignee_name: string | null; reviewer_id: number | null; reviewer_name: string | null; template_id: number | null;
  }>(
    `SELECT t.id, t.client_id, COALESCE(c.trade_name, c.legal_name) AS client_name, c.status AS client_status, t.title, t.period, t.due_date, t.status, t.priority,
            t.assignee_id, ua.full_name AS assignee_name, t.reviewer_id, ur.full_name AS reviewer_name, ti.template_id
       FROM tasks t JOIN clients c ON c.id = t.client_id
       LEFT JOIN users ua ON ua.id = t.assignee_id LEFT JOIN users ur ON ur.id = t.reviewer_id
       LEFT JOIN task_template_items ti ON ti.id = t.template_item_id
      WHERE t.id = ?`,
    [id],
    db,
  );
  if (!t) return null;
  const roles = t.assignee_id
    ? (await query<{ team_role: string }>(`SELECT DISTINCT a.team_role FROM assignments a WHERE a.user_id = ? AND a.client_id = ? AND ${activeAssignmentSql("a")}`, [t.assignee_id, t.client_id], db)).map((r) => r.team_role)
    : [];
  return {
    module: "task",
    id: t.id,
    clientId: t.client_id,
    clientName: t.client_name,
    open: t.status !== "approved",
    dueDate: t.due_date,
    fields: {
      client: t.client_id,
      client_status: t.client_status,
      priority: t.priority,
      status: t.status,
      period: t.period,
      template: t.template_id,
      assignee_team_role: roles,
      has_reviewer: t.reviewer_id !== null,
    },
    values: {
      "task.title": t.title,
      "task.period": monthName(t.period),
      "task.due_date": dmy(t.due_date),
      "task.status": TASK_STATUS_LABELS[t.status as keyof typeof TASK_STATUS_LABELS] ?? t.status,
      "task.priority": label(t.priority),
      "task.assignee": t.assignee_name ?? "",
      "task.reviewer": t.reviewer_name ?? "",
    },
    people: { task_assignee: t.assignee_id, task_reviewer: t.reviewer_id },
    snapshot: { priority: t.priority, assignee_id: t.assignee_id, reviewer_id: t.reviewer_id, status: t.status },
    label: t.title,
  };
}

async function loadRequest(id: number, db?: Db): Promise<RecordContext | null> {
  const r = await queryOne<{ id: number; client_id: number; client_name: string; description: string; due_date: string | null; status: string; priority: string; task_id: number | null; assignee_id: number | null; assignee_name: string | null; requested_by: number | null }>(
    `SELECT r.id, r.client_id, COALESCE(c.trade_name, c.legal_name) AS client_name, r.description, r.due_date, r.status, r.priority, r.task_id,
            r.assignee_id, u.full_name AS assignee_name, r.requested_by
       FROM document_requests r JOIN clients c ON c.id = r.client_id LEFT JOIN users u ON u.id = r.assignee_id
      WHERE r.id = ?`,
    [id],
    db,
  );
  if (!r) return null;
  const reference = crNumber(r.id);
  return {
    module: "request",
    id: r.id,
    clientId: r.client_id,
    clientName: r.client_name,
    open: r.status === "open",
    dueDate: r.due_date,
    fields: { client: r.client_id, priority: r.priority, linked_to_task: r.task_id !== null, assignee_set: r.assignee_id !== null },
    values: {
      "request.reference": reference,
      "request.description": r.description,
      "request.due_date": dmy(r.due_date),
      "request.priority": label(r.priority),
      "request.assignee": r.assignee_name ?? "",
    },
    people: { request_assignee: r.assignee_id, request_creator: r.requested_by },
    snapshot: { priority: r.priority, assignee_id: r.assignee_id, status: r.status },
    label: `${reference} · ${r.description}`,
  };
}

async function loadFiling(id: number, db?: Db): Promise<RecordContext | null> {
  const f = await queryOne<{ id: number; client_id: number; client_name: string; rule_code: string; period_label: string; due_date: string; status: string; handled_by: string; assignee_id: number | null }>(
    `SELECT f.id, f.client_id, COALESCE(c.trade_name, c.legal_name) AS client_name, f.rule_code, f.period_label, f.due_date, f.status, f.handled_by, f.assignee_id
       FROM compliance_filings f JOIN clients c ON c.id = f.client_id WHERE f.id = ?`,
    [id],
    db,
  );
  if (!f) return null;
  const name = RULE_BY_CODE.get(f.rule_code)?.name ?? f.rule_code;
  return {
    module: "filing",
    id: f.id,
    clientId: f.client_id,
    clientName: f.client_name,
    open: f.status !== "filed" && f.status !== "not_applicable",
    dueDate: f.due_date,
    fields: { client: f.client_id, filing_type: f.rule_code, handled_by: f.handled_by },
    values: { "filing.name": name, "filing.period": f.period_label, "filing.due_date": dmy(f.due_date) },
    people: { filing_owner: f.assignee_id },
    snapshot: { status: f.status },
    label: `${name} ${f.period_label}`,
  };
}

async function loadInvoice(id: number, db?: Db): Promise<RecordContext | null> {
  const i = await queryOne<{ id: number; client_id: number; client_name: string; invoice_number: string; total: string; due_date: string; status: string }>(
    `SELECT si.id, e.client_id, COALESCE(c.trade_name, c.legal_name) AS client_name, si.invoice_number, si.total, si.due_date, si.status
       FROM service_invoices si JOIN engagements e ON e.id = si.engagement_id JOIN clients c ON c.id = e.client_id WHERE si.id = ?`,
    [id],
    db,
  );
  if (!i) return null;
  return {
    module: "invoice",
    id: i.id,
    clientId: i.client_id,
    clientName: i.client_name,
    open: i.status === "issued" || i.status === "overdue",
    dueDate: i.due_date,
    fields: { client: i.client_id, amount: Number(i.total) },
    values: { "invoice.number": i.invoice_number, "invoice.total": inr(Number(i.total)), "invoice.due_date": dmy(i.due_date) },
    people: {},
    snapshot: { status: i.status },
    label: `Invoice ${i.invoice_number}`,
  };
}

const LOADERS: Record<Module, (id: number, db?: Db) => Promise<RecordContext | null>> = { task: loadTask, request: loadRequest, filing: loadFiling, invoice: loadInvoice };
export const loadRecord = (module: Module, id: number, db?: Db) => LOADERS[module](id, db);

// ── Conditions ──

/** Whether one condition holds for the record. */
export function conditionHolds(c: Condition, ctx: RecordContext): boolean {
  const actual = ctx.fields[c.field];
  const list = Array.isArray(c.value) ? c.value.map(String) : [];
  const has = () => (Array.isArray(actual) ? actual.some((a) => list.includes(String(a))) : actual !== null && actual !== undefined && list.includes(String(actual)));
  switch (c.op) {
    case "in":
      return has();
    case "not_in":
      return !has();
    case "is":
      return actual === c.value;
    case "eq":
      return actual === c.value;
    case "before":
      return typeof actual === "string" && actual < String(c.value);
    case "after":
      return typeof actual === "string" && actual > String(c.value);
    case "gte":
      return typeof actual === "number" && actual >= Number(c.value);
    case "lte":
      return typeof actual === "number" && actual <= Number(c.value);
    default:
      return false;
  }
}

/** All conditions hold (AND). Returns the index of the first that doesn't, or -1. */
export const firstFailing = (conditions: Condition[], ctx: RecordContext) => conditions.findIndex((c) => !conditionHolds(c, ctx));

// ── Links and templates ──

/** The record's page in a staff portal (null when that portal has no page for it). */
export function recordPath(module: Module, id: number, portal: Portal): string | null {
  const p = portal === "app" ? null : portal;
  if (!p) return null;
  switch (module) {
    case "task":
      return `/${p}/tasks`;
    case "request":
      return `/${p}/documents?request=${id}`;
    case "filing":
      return `/${p}/compliance`;
    case "invoice":
      return p === "admin" ? "/admin/invoices" : null;
  }
}

export interface Recipient {
  id: number;
  email: string;
  full_name: string;
  portal: Portal;
}

const MISSING = "—";
const PLACEHOLDER = /\{\{\s*([^{}]*?)\s*\}\}/g;

/** Every placeholder's value for this record and recipient. Missing values show as "—". */
export function placeholderValues(ctx: RecordContext, to: Pick<Recipient, "full_name" | "portal">, today = istToday()) {
  const path = recordPath(ctx.module, ctx.id, to.portal);
  return {
    ...ctx.values,
    ...dueValues(ctx.dueDate, today),
    "recipient.first_name": to.full_name.trim().split(/\s+/)[0] ?? "",
    "client.name": ctx.clientName,
    link: path ? `${env.APP_URL}${path}` : "",
    today: dmy(today),
  } as Record<string, string>;
}

/** Fills placeholders; `html` escapes the values (the template text is escaped by the caller). */
export function fill(template: string, values: Record<string, string>, html = false) {
  return template.replace(PLACEHOLDER, (_, key: string) => {
    const v = values[key];
    const s = v === undefined || v === "" ? MISSING : v;
    return html ? escapeHtml(s) : s;
  });
}
