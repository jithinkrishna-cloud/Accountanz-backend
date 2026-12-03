import { execute, query, queryOne, withTransaction } from "../../database/connection.js";
import type { AuthUser } from "../../types/auth.types.js";
import { AppError } from "../../utils/app-error.js";
import { crNumberSql, CR_OFFSET } from "../../utils/cr.js";
import { recordAudit } from "../audit/audit.service.js";
import { renderEmail, renderInApp } from "./workflow.actions.js";
import {
  catalog,
  COMMON_RECIPIENTS,
  CONDITION_FIELDS,
  EVENTS,
  LIMITS,
  MODULE_LABELS,
  OPERATORS,
  RECIPIENTS,
  SET_FIELDS,
  TASK_STATUS_LABELS,
  type Module,
} from "./workflow.catalog.js";
import { conditionHolds, istToday, loadRecord, type RecordContext } from "./workflow.context.js";
import { resolveRecipients } from "./workflow.recipients.js";
import { assertValidRule, FILING_TYPES, ruleProblems, type Action, type Condition, type RuleDefinition, type RuleInput, type Trigger } from "./workflow.validation.js";

// ── Names for ids (clients, templates, staff), used to describe rules in words ──

export interface Options {
  clients: { id: number; name: string }[];
  templates: { id: number; name: string }[];
  staff: { id: number; name: string; role: string }[];
  filing_types: { key: string; label: string }[];
}

export async function options(): Promise<Options> {
  const [clients, templates, staff] = await Promise.all([
    query<{ id: number; name: string }>(`SELECT id, COALESCE(trade_name, legal_name) AS name FROM clients ORDER BY name`),
    query<{ id: number; name: string }>(`SELECT id, name FROM task_templates ORDER BY name`),
    query<{ id: number; name: string; role: string }>(
      `SELECT id, full_name AS name, portal_role AS role FROM users WHERE status = 'active' AND portal_role NOT IN ('client_owner', 'client_member') ORDER BY full_name`,
    ),
  ]);
  return { clients, templates, staff, filing_types: FILING_TYPES };
}

const human = (s: string) => (s === "cfo" ? "CFO" : s.replaceAll("_", " ").replace(/^\w/, (c) => c.toUpperCase()));
const list = (xs: string[]) => (xs.length <= 3 ? xs.join(", ") : `${xs.slice(0, 3).join(", ")} and ${xs.length - 3} more`);

export function describeTrigger(module: Module, t: Trigger) {
  if (t.type === "event") {
    const e = EVENTS[module].find((x) => x.key === t.event)?.label ?? t.event;
    return t.event === "status_changed" && t.to_status ? `${e} to ${TASK_STATUS_LABELS[t.to_status]}` : e;
  }
  const what = module === "invoice" ? "Invoice" : module === "request" ? "Request" : module === "filing" ? "Filing" : "Task";
  if (t.when === "on") return `${what} due today (checked daily at 08:00 IST)`;
  return `${t.days} day${t.days === 1 ? "" : "s"} ${t.when} the ${what.toLowerCase()}'s due date (checked daily at 08:00 IST)`;
}

export function describeCondition(module: Module, c: Condition, o: Options) {
  const field = CONDITION_FIELDS[module].find((f) => f.key === c.field);
  if (!field) return c.field;
  const op = OPERATORS[field.kind].find((x) => x.key === c.op)?.label ?? c.op;
  let value: string;
  if (field.kind === "bool") value = c.value ? "yes" : "no";
  else if (field.kind === "amount") value = `₹${Number(c.value).toLocaleString("en-IN")}`;
  else if (Array.isArray(c.value)) {
    const names = c.value.map((v) =>
      field.source === "clients"
        ? (o.clients.find((x) => x.id === Number(v))?.name ?? `#${v}`)
        : field.source === "templates"
          ? (o.templates.find((x) => x.id === Number(v))?.name ?? `#${v}`)
          : field.key === "filing_type"
            ? (FILING_TYPES.find((f) => f.key === v)?.label ?? String(v))
            : field.key === "status"
              ? (TASK_STATUS_LABELS[v as keyof typeof TASK_STATUS_LABELS] ?? String(v))
              : human(String(v)),
    );
    value = list(names);
  } else value = String(c.value);
  return `${field.label} ${op} ${value}`;
}

const RECIPIENT_LABELS = new Map<string, string>([...Object.values(RECIPIENTS).flat(), ...COMMON_RECIPIENTS].map((r) => [r.key, r.label]));
const recipientName = (r: string, o: Options) => (r.startsWith("user:") ? (o.staff.find((s) => s.id === Number(r.slice(5)))?.name ?? `User #${r.slice(5)}`) : (RECIPIENT_LABELS.get(r) ?? r));

export function describeAction(module: Module, a: Action, o: Options) {
  if (a.type === "set_field") {
    const f = SET_FIELDS[module].find((x) => x.key === a.field);
    const value = a.value.startsWith("user:")
      ? recipientName(a.value, o)
      : a.value.startsWith("role:")
        ? `the client's ${human(a.value.slice(5)).toLowerCase()}`
        : human(a.value);
    return `Set ${f?.label.toLowerCase() ?? a.field} to ${value}`;
  }
  const who = list(a.recipients.map((r) => recipientName(r, o)));
  return a.type === "in_app" ? `In-app notice to ${who}: "${a.title}"` : `Email to ${who}: "${a.subject}"`;
}

// ── Rules ──

interface RuleRow {
  id: number;
  name: string;
  description: string | null;
  module: Module;
  trigger_type: "event" | "date";
  trigger_def: unknown;
  conditions: unknown;
  actions: unknown;
  enabled: number;
  system_key: string | null;
  version: number;
  created_at: string;
  updated_at: string;
  updated_by_name: string | null;
  last_run_at: string | null;
  runs_7d: number;
  failures_7d: number;
  not_matched_7d: number;
}

const json = <T>(v: unknown): T => (typeof v === "string" ? (JSON.parse(v) as T) : (v as T));

const RULE_SQL = `
  SELECT w.id, w.name, w.description, w.module, w.trigger_type, w.trigger_def, w.conditions, w.actions, w.enabled, w.system_key, w.version,
         w.created_at, w.updated_at, uu.full_name AS updated_by_name,
         (SELECT MAX(r.created_at) FROM workflow_runs r WHERE r.rule_id = w.id) AS last_run_at,
         (SELECT COUNT(*) FROM workflow_runs r WHERE r.rule_id = w.id AND r.created_at >= UTC_TIMESTAMP() - INTERVAL 7 DAY) AS runs_7d,
         (SELECT COUNT(*) FROM workflow_runs r WHERE r.rule_id = w.id AND r.created_at >= UTC_TIMESTAMP() - INTERVAL 7 DAY AND r.status IN ('failed', 'partly_done')) AS failures_7d,
         (SELECT CAST(COALESCE(SUM(d.not_matched), 0) AS UNSIGNED) FROM workflow_rule_daily d WHERE d.rule_id = w.id AND d.day >= CURDATE() - INTERVAL 7 DAY) AS not_matched_7d
    FROM workflow_rules w LEFT JOIN users uu ON uu.id = w.updated_by
   WHERE w.deleted_at IS NULL`;

function toView(r: RuleRow, o: Options) {
  const trigger = json<Trigger>(r.trigger_def);
  const conditions = json<Condition[]>(r.conditions);
  const actions = json<Action[]>(r.actions);
  // Checked again on every read: a built-in notice extended later shows up here as an overlap to fix.
  const problems = Object.values(ruleProblems({ module: r.module, trigger, conditions, actions }));
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    module: r.module,
    module_label: MODULE_LABELS[r.module],
    trigger,
    conditions,
    actions,
    enabled: Boolean(r.enabled),
    built_in: r.system_key !== null,
    version: r.version,
    updated_at: r.updated_at,
    updated_by_name: r.updated_by_name,
    last_run_at: r.last_run_at,
    runs_7d: Number(r.runs_7d),
    failures_7d: Number(r.failures_7d),
    not_matched_7d: Number(r.not_matched_7d),
    summary: {
      trigger: describeTrigger(r.module, trigger),
      conditions: conditions.map((c) => describeCondition(r.module, c, o)),
      actions: actions.map((a) => describeAction(r.module, a, o)),
    },
    problems,
  };
}
export type RuleView = ReturnType<typeof toView>;

export async function listRules() {
  const [rows, o] = await Promise.all([query<RuleRow>(`${RULE_SQL} ORDER BY w.enabled DESC, w.name, w.id`), options()]);
  return rows.map((r) => toView(r, o));
}

export async function getRule(id: number) {
  const row = await queryOne<RuleRow>(`${RULE_SQL} AND w.id = ?`, [id]);
  if (!row) throw AppError.notFound("Workflow rule");
  return toView(row, await options());
}

const definitionOf = (r: RuleInput): RuleDefinition => ({ name: r.name, module: r.module, trigger: r.trigger, conditions: r.conditions, actions: r.actions });

async function saveVersion(ruleId: number, version: number, def: RuleDefinition, userId: number, conn: Parameters<typeof execute>[2]) {
  await execute(`INSERT INTO workflow_rule_versions (rule_id, version, definition, saved_by) VALUES (?, ?, ?, ?)`, [ruleId, version, JSON.stringify(def), userId], conn);
}

/** "Name: a → b · Trigger: … → …", the parts of a rule that changed, in words. */
function describeChanges(before: RuleView, after: RuleInput, o: Options) {
  const parts: string[] = [];
  const cmp = (label: string, a: string, b: string) => a !== b && parts.push(`${label}: ${a || "—"} → ${b || "—"}`);
  cmp("Name", before.name, after.name);
  cmp("Description", before.description ?? "", after.description ?? "");
  cmp("Module", MODULE_LABELS[before.module], MODULE_LABELS[after.module]);
  cmp("Trigger", before.summary.trigger, describeTrigger(after.module, after.trigger));
  cmp("Conditions", before.summary.conditions.join("; ") || "none", after.conditions.map((c) => describeCondition(after.module, c, o)).join("; ") || "none");
  cmp("Actions", before.summary.actions.join("; "), after.actions.map((a) => describeAction(after.module, a, o)).join("; "));
  return parts;
}

export async function createRule(actor: AuthUser, input: RuleInput) {
  assertValidRule(input);
  const id = await withTransaction(async (conn) => {
    const res = await execute(
      `INSERT INTO workflow_rules (name, description, module, trigger_type, trigger_event, trigger_def, conditions, actions, enabled, version, created_by, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?)`,
      [input.name, input.description, input.module, input.trigger.type, input.trigger.type === "event" ? input.trigger.event : "due_date", JSON.stringify(input.trigger), JSON.stringify(input.conditions), JSON.stringify(input.actions), actor.id, actor.id],
      conn,
    );
    await saveVersion(res.insertId, 1, definitionOf(input), actor.id, conn);
    const o = await options();
    await recordAudit(
      actor,
      { action: "Workflow rule created", entityType: "WorkflowRule", entityId: res.insertId, details: `${input.name} (disabled) · ${describeTrigger(input.module, input.trigger)} · ${input.actions.map((a) => describeAction(input.module, a, o)).join("; ")}` },
      conn,
    );
    return res.insertId;
  });
  return getRule(id);
}

/** Saves an edit; it applies from the next run. `version` must be the one the editor loaded (no silent overwrites). */
export async function updateRule(actor: AuthUser, id: number, input: RuleInput & { version: number }) {
  assertValidRule(input);
  const before = await getRule(id);
  if (before.version !== input.version) throw AppError.conflict("Someone else changed this rule while you were editing. Reload it and make your change again.");
  if (before.built_in && before.module !== input.module) throw AppError.conflict("A built-in rule's module can't change");
  const o = await options();
  const changes = describeChanges(before, input, o);
  if (!changes.length) return before;
  await withTransaction(async (conn) => {
    const res = await execute(
      `UPDATE workflow_rules SET name = ?, description = ?, module = ?, trigger_type = ?, trigger_event = ?, trigger_def = ?, conditions = ?, actions = ?, version = version + 1, updated_by = ?
        WHERE id = ? AND version = ? AND deleted_at IS NULL`,
      [input.name, input.description, input.module, input.trigger.type, input.trigger.type === "event" ? input.trigger.event : "due_date", JSON.stringify(input.trigger), JSON.stringify(input.conditions), JSON.stringify(input.actions), actor.id, id, input.version],
      conn,
    );
    if (res.affectedRows !== 1) throw AppError.conflict("Someone else changed this rule while you were editing. Reload it and make your change again.");
    await saveVersion(id, input.version + 1, definitionOf(input), actor.id, conn);
    await recordAudit(actor, { action: "Workflow rule changed", entityType: "WorkflowRule", entityId: id, details: `${before.name} (version ${input.version + 1}) · ${changes.join(" · ")}` }, conn);
  });
  return getRule(id);
}

export async function setEnabled(actor: AuthUser, id: number, enabled: boolean) {
  const rule = await getRule(id);
  if (rule.enabled === enabled) return rule;
  if (enabled) {
    if (rule.problems.length) throw new AppError("VALIDATION_ERROR", `Fix this rule before turning it on: ${rule.problems[0]}`);
    const n = (await queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM workflow_rules WHERE enabled = 1 AND deleted_at IS NULL`))!.n;
    if (n >= LIMITS.enabledRules) throw AppError.conflict(`At most ${LIMITS.enabledRules} rules can be on at once. Turn one off first.`);
  }
  await withTransaction(async (conn) => {
    await execute(`UPDATE workflow_rules SET enabled = ?, updated_by = ? WHERE id = ? AND deleted_at IS NULL`, [enabled ? 1 : 0, actor.id, id], conn);
    await recordAudit(actor, { action: enabled ? "Workflow rule enabled" : "Workflow rule disabled", entityType: "WorkflowRule", entityId: id, details: rule.name }, conn);
  });
  return getRule(id);
}

/** Soft delete: the rule leaves the list; its runs stay in the log. Built-in rules can't be deleted. */
export async function deleteRule(actor: AuthUser, id: number) {
  const rule = await getRule(id);
  if (rule.built_in) throw AppError.conflict("Built-in rules can't be deleted. Turn it off instead.");
  await withTransaction(async (conn) => {
    await execute(`UPDATE workflow_rules SET deleted_at = UTC_TIMESTAMP(), enabled = 0, updated_by = ? WHERE id = ?`, [actor.id, id], conn);
    await recordAudit(actor, { action: "Workflow rule deleted", entityType: "WorkflowRule", entityId: id, details: rule.name }, conn);
  });
}

/** A copy, off, named "Copy of …". */
export async function duplicateRule(actor: AuthUser, id: number) {
  const rule = await getRule(id);
  const name = `Copy of ${rule.name}`.slice(0, LIMITS.name);
  const copy = await createRule(actor, { name, description: rule.description, module: rule.module, trigger: rule.trigger, conditions: rule.conditions, actions: rule.actions });
  await recordAudit(actor, { action: "Workflow rule duplicated", entityType: "WorkflowRule", entityId: copy.id, details: `${rule.name} → ${name}` });
  return copy;
}

// ── Preview against a real record ──

/** Recent records of a module to preview with, by text or CR number. */
export async function searchRecords(module: Module, q?: string) {
  const like = `%${q ?? ""}%`;
  const crId = q && /^cr-?\d+$/i.test(q.trim()) ? Number(q.trim().replace(/\D/g, "")) - CR_OFFSET : null;
  const client = "COALESCE(c.trade_name, c.legal_name)";
  const sql: Record<Module, string> = {
    task: `SELECT t.id, CONCAT(t.title, ' · ', ${client}, ' · ', t.period) AS label FROM tasks t JOIN clients c ON c.id = t.client_id
            WHERE t.title LIKE ? OR ${client} LIKE ? ORDER BY t.id DESC LIMIT 20`,
    request: `SELECT r.id, CONCAT(${crNumberSql("r.id")}, ' · ', r.description, ' · ', ${client}) AS label FROM document_requests r JOIN clients c ON c.id = r.client_id
            WHERE r.description LIKE ? OR ${client} LIKE ? ${crId ? "OR r.id = ?" : ""} ORDER BY r.id DESC LIMIT 20`,
    filing: `SELECT f.id, CONCAT(f.rule_code, ' ', f.period_label, ' · ', ${client}) AS label FROM compliance_filings f JOIN clients c ON c.id = f.client_id
            WHERE f.rule_code LIKE ? OR ${client} LIKE ? ORDER BY f.due_date DESC, f.id DESC LIMIT 20`,
    invoice: `SELECT si.id, CONCAT(si.invoice_number, ' · ', ${client}) AS label FROM service_invoices si JOIN engagements e ON e.id = si.engagement_id JOIN clients c ON c.id = e.client_id
            WHERE si.invoice_number LIKE ? OR ${client} LIKE ? ORDER BY si.id DESC LIMIT 20`,
  };
  return query<{ id: number; label: string }>(sql[module], crId ? [like, like, crId] : [like, like]);
}

async function previewSetField(module: Module, a: Extract<Action, { type: "set_field" }>, ctx: RecordContext, o: Options) {
  const f = SET_FIELDS[module].find((x) => x.key === a.field);
  const column = f?.kind === "priority" ? "priority" : "assignee_id";
  const now = ctx.snapshot[column];
  const nowText = f?.kind === "priority" ? human(String(now)) : now ? (o.staff.find((s) => s.id === now)?.name ?? `#${now}`) : "Unassigned";
  if (!ctx.open) return `Would do nothing: the ${module} is closed`;
  return `${describeAction(module, a, o)} (now ${nowText})`;
}

/**
 * What the rule would do to a record now: which conditions hold, who each notice would reach (and who would be
 * skipped, and why), and the notices themselves, rendered by the same code that sends them. Nothing is sent.
 */
export async function previewRule(actor: AuthUser, input: Pick<RuleInput, "module" | "trigger" | "conditions" | "actions"> & { record_id: number }) {
  const problems = ruleProblems(input);
  const ctx = await loadRecord(input.module, input.record_id);
  if (!ctx) throw AppError.notFound("Record");
  const o = await options();
  const conditions = input.conditions.map((c) => ({ text: describeCondition(input.module, c, o), holds: conditionHolds(c, ctx) }));
  let dateNote: string | null = null;
  if (input.trigger.type === "date") {
    const t = input.trigger;
    if (!ctx.dueDate) dateNote = "This record has no due date, so date rules never run for it.";
    else if (!ctx.open) dateNote = "This record is closed, so date rules skip it.";
    else {
      // The day whose 08:00 check looks for this due date.
      const runDay = new Date(Date.parse(`${ctx.dueDate}T00:00:00Z`) + (t.when === "before" ? -t.days : t.when === "after" ? t.days : 0) * 86_400_000).toISOString().slice(0, 10);
      const today = istToday();
      const dmy = (d: string) => d.split("-").reverse().join("-");
      dateNote =
        runDay === today ? "Its turn is today's 08:00 check." : runDay > today ? `Its turn is the 08:00 check on ${dmy(runDay)}.` : `Its day (${dmy(runDay)}) has passed, so this rule won't run for it unless the due date changes.`;
    }
  }
  const actions = [];
  for (const a of input.actions) {
    if (a.type === "set_field") {
      actions.push({ type: a.type, description: await previewSetField(input.module, a, ctx, o), recipients: [], skipped: [], message: null });
      continue;
    }
    const { to, skipped } = await resolveRecipients(a.recipients, ctx);
    const sample = to[0] ?? { full_name: actor.fullName, portal: "admin" as const };
    const message =
      a.type === "in_app"
        ? { kind: "in_app" as const, ...renderInApp(a, ctx, sample) }
        : (() => {
            const e = renderEmail(a, ctx, sample);
            return { kind: "email" as const, subject: e.subject, html: e.html, text: e.text };
          })();
    actions.push({ type: a.type, description: describeAction(input.module, a, o), recipients: to.map((r) => r.full_name), skipped, message, sample_for: sample.full_name });
  }
  return {
    record: { id: ctx.id, label: ctx.label, client: ctx.clientName, open: ctx.open },
    problems: Object.values(problems),
    conditions,
    matches: conditions.every((c) => c.holds),
    date_note: dateNote,
    actions,
  };
}

export const getCatalog = async () => ({ ...catalog(), options: await options() });
