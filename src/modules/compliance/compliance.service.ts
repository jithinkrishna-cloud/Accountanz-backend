import { withTransaction, type Param } from "../../database/connection.js";
import { type JobRunner, runSteps } from "../../jobs/job-runner.js";
import type { AuthUser } from "../../types/auth.types.js";
import { AppError } from "../../utils/app-error.js";
import { logger } from "../../utils/logger.js";
import { clientScope, isAdmin, requireClientAccess } from "../access/client-access.js";
import { recordAudit } from "../audit/audit.service.js";
import { addDays, AUTHORITY_LABELS, RULE_BY_CODE, RULES, type ComplianceProfile, type Rule } from "./compliance.rules.js";
import * as repo from "./compliance.repository.js";
import { notifyFiled, runReminders } from "./compliance.reminders.js";
import { sendDocumentDueReminders } from "../notifications/notification.service.js";
import type { CloseStaleInput, FileInput, FilingListQuery, FilingUpdateInput, RequestDocumentsInput, SettingsInput } from "./compliance.validation.js";
import { requestFromClient, storeProof } from "./compliance.documents.js";
import { mirrorFiling, reconcileClient } from "../project-items/item.sources.js";
import { todayIst } from "../timesheets/timesheet.guard.js";

/**
 * Compliance calendar. Which filings a client has comes from their registrations (compliance.rules); a generator
 * creates each period ahead of time with an owner; staff move it to filed with an acknowledgement number. Filings
 * the client's package doesn't cover are "client files": tracked and visible, but not assigned to the team.
 */

/** How far ahead (and back, on first run) periods are created. */
const AHEAD_DAYS = 75;
const BACK_DAYS = 30;
/** Due dates are Indian dates, so "today" is the date in India, not on the server. */
const today = () => todayIst();
const registered = (s: string | null) => s === "registered";

export function toProfile(r: repo.ProfileRow): ComplianceProfile {
  return {
    business_type: r.business_type,
    state: r.state,
    gstin_registered: registered(r.gstin_status),
    gst_frequency: r.gst_filing_frequency,
    tan_registered: registered(r.tan_status),
    pf_registered: registered(r.pf_status),
    esi_registered: registered(r.esi_status),
    pt_registered: registered(r.professional_tax_status),
    tax_audit: !!r.tax_audit_applicable,
    annual_turnover: r.annual_turnover == null ? null : Number(r.annual_turnover),
    agm_date: r.agm_date,
  };
}

/** For one client: every rule, whether it applies (auto or overridden), who files it and the default owner. */
async function resolveRules(clientId: number, row: repo.ProfileRow) {
  const p = toProfile(row);
  const [services, team, overrides] = await Promise.all([repo.engagedServices(clientId), repo.teamByRole(clientId), repo.settings(clientId)]);
  const byRule = new Map(overrides.map((s) => [s.rule_code, s]));
  const ownerFor = (rule: Rule) =>
    team.find((m) => m.team_role === rule.defaultRole)?.user_id ?? team.find((m) => m.team_role === "finance_manager")?.user_id ?? team[0]?.user_id ?? null;
  return RULES.map((rule) => {
    const auto = rule.applies(p);
    const s = byRule.get(rule.code);
    const enabled = s?.enabled == null ? auto.applies : !!s.enabled;
    const engaged = !!rule.service && services.includes(rule.service);
    const handledBy: repo.HandledBy = s?.handled_by ?? (engaged ? "team" : "client");
    return { rule, profile: p, auto, setting: s ?? null, enabled, engaged, handledBy, assignee: handledBy === "team" ? (s?.assignee_id ?? ownerFor(rule)) : null, team, ownerFor };
  });
}

/** Creates missing periods for one client within the window; tidies rules that no longer apply. Idempotent. */
export async function generateForClient(clientId: number) {
  const row = await repo.profile(clientId);
  if (!row || !["active", "onboarding"].includes(row.client_status)) return 0;
  const now = today();
  const from = addDays(now, -BACK_DAYS);
  const to = addDays(now, AHEAD_DAYS);
  let created = 0;
  const rules = await resolveRules(clientId, row);
  const team = rules[0]?.team ?? [];
  const teamIds = [...new Set(team.map((m) => m.user_id))];
  const nameOf = (id: number | null) => (id == null ? "nobody (unassigned)" : (team.find((m) => m.user_id === id)?.full_name ?? `user #${id}`));
  for (const r of rules) {
    if (!r.enabled) {
      await repo.removeFutureUntouched(clientId, r.rule.code, now);
      continue;
    }
    // The rule's owner: the per-client choice while that person is still on the team, otherwise the default by role.
    const override = r.setting?.assignee_id ?? null;
    const owner = override != null && teamIds.includes(override) ? override : r.ownerFor(r.rule);
    for (const period of r.rule.periods(from, to, r.profile)) {
      if (await repo.insertIfMissing({ client_id: clientId, rule_code: r.rule.code, ...period, handled_by: r.handledBy, assignee_id: r.handledBy === "team" ? owner : null })) created++;
    }
    await repo.refreshOpen(clientId, r.rule.code, r.handledBy, owner, now);
    for (const m of await repo.reassignDeparted(clientId, r.rule.code, teamIds, owner)) {
      await recordAudit(null, {
        action: "Filing owner reassigned", entityType: "ComplianceFiling", entityId: m.id, clientId, actorLabel: "Compliance",
        details: `${r.rule.name} ${m.period_label}: owner ${m.assignee_name ?? `user #${m.assignee_id}`} is no longer on the client's team → ${nameOf(owner)}`,
      });
    }
  }
  // New filings, and owners refreshOpen changed, go onto the client's Workspace board (never fails the generation).
  try {
    await reconcileClient(clientId);
  } catch (err) {
    logger.warn({ err, clientId }, "Couldn't link compliance work to the Workspace board");
  }
  return created;
}

export async function generateAll() {
  let created = 0;
  for (const p of await repo.activeProfiles()) created += await generateForClient(p.client_id);
  return created;
}

// ── Background generation (daily; also at start-up) ──

/**
 * Every 6 hours (keeps the 75-day window topped up): create filings, send compliance reminders, then remind clients
 * of document requests due tomorrow. A failing step doesn't stop the next. Each reminder goes out once, even if the
 * job runs again after a crash (claims, unique in-app events, and the email delivery ledger).
 */
export function registerComplianceJobs(runner: JobRunner) {
  runner.recurring("compliance", {
    everySeconds: 6 * 60 * 60,
    firstDelaySeconds: 2,
    leaseSeconds: 15 * 60,
    run: () =>
      runSteps([
        ["Compliance generation", async () => { const n = await generateAll(); if (n) logger.info(`Compliance: ${n} filing period(s) created`); }],
        ["Compliance reminders", () => runReminders()],
        ["Document due reminders", async () => { const n = await sendDocumentDueReminders(); if (n) logger.info({ count: n }, "Document due reminders sent"); }],
      ]),
  });
}

// ── Views ──

const describe = (code: string) => {
  const r = RULE_BY_CODE.get(code);
  return { rule_name: r?.name ?? code, authority: r?.authority ?? null, authority_label: r ? AUTHORITY_LABELS[r.authority] : null, rule_description: r?.description ?? null };
};
const isOpen = (s: repo.FilingStatus) => s === "upcoming" || s === "in_progress" || s === "waiting_client";
const toView = (f: repo.FilingRow) => ({
  ...f,
  ...describe(f.rule_code),
  amount_paid: f.amount_paid == null ? null : Number(f.amount_paid),
  overdue: isOpen(f.status) && f.due_date < today(),
  days_left: Math.round((Date.parse(`${f.due_date}T00:00:00Z`) - Date.parse(`${today()}T00:00:00Z`)) / 86_400_000),
});
export type FilingView = ReturnType<typeof toView>;

export async function listFilings(actor: AuthUser, q: FilingListQuery) {
  if (q.client_id) await requireClientAccess(actor, q.client_id);
  const scope = clientScope(actor, "f.client_id");
  const rule_codes = q.authority ? RULES.filter((r) => r.authority === q.authority).map((r) => r.code) : undefined;
  const assignee_id = q.mine ? actor.id : q.assignee_id;
  const [page, s] = await Promise.all([
    repo.listFilings({ scope, client_id: q.client_id, status: q.status, view: q.view, rule_codes, assignee_id, handled_by: q.handled_by, from: q.from, to: q.to, today: today(), page: q.page, pageSize: q.pageSize }),
    repo.summary(scope, q.client_id ? { sql: "f.client_id = ?", params: [q.client_id] } : q.mine ? { sql: "f.assignee_id = ?", params: [actor.id] } : { sql: "1 = 1", params: [] }, today()),
  ]);
  const n = (v: string | undefined) => Number(v ?? 0);
  return {
    items: page.items.map(toView),
    total: page.total,
    page: q.page,
    pageSize: q.pageSize,
    summary: { overdue: n(s?.overdue), week: n(s?.week), waiting: n(s?.waiting), filed_month: n(s?.filed_month), open: n(s?.open), unassigned: n(s?.unassigned) },
  };
}

async function requireFiling(actor: AuthUser, id: number) {
  const f = await repo.findFiling(id);
  if (!f) throw AppError.notFound("Filing");
  await requireClientAccess(actor, f.client_id, "Filing");
  return f;
}

export async function getFiling(actor: AuthUser, id: number) {
  const f = await requireFiling(actor, id);
  const [hist, team] = await Promise.all([repo.history(id), repo.teamByRole(f.client_id)]);
  return { ...toView(f), history: hist, team: dedupe(team) };
}

const dedupe = (team: { user_id: number; full_name: string; team_role: string }[]) => {
  const m = new Map<number, { user_id: number; full_name: string; roles: string[] }>();
  for (const t of team) {
    const e = m.get(t.user_id);
    if (e) e.roles.push(t.team_role);
    else m.set(t.user_id, { user_id: t.user_id, full_name: t.full_name, roles: [t.team_role] });
  }
  return [...m.values()];
};

const STATUS_LABEL: Record<repo.FilingStatus, string> = { upcoming: "Upcoming", in_progress: "In progress", waiting_client: "Waiting on client", filed: "Filed", not_applicable: "Not applicable" };

/** Status (not "filed": that needs the acknowledgement), owner, who files it, notes, due date with a reason. */
export async function updateFiling(actor: AuthUser, id: number, input: FilingUpdateInput) {
  const f = await requireFiling(actor, id);
  const fields: Record<string, Param> = {};
  const changes: string[] = [];
  if (input.status && input.status !== f.status) {
    if (input.status === "not_applicable" && !input.notes && !f.notes) throw new AppError("VALIDATION_ERROR", "Say why it doesn't apply", { fieldErrors: { notes: ["Say why it doesn't apply"] } });
    fields.status = input.status;
    if (f.status === "filed") Object.assign(fields, { filed_on: null, filed_by: null }); // reopened; the ack stays for reference
    changes.push(`${STATUS_LABEL[f.status]} → ${STATUS_LABEL[input.status]}`);
  }
  if (input.assignee_id !== undefined && input.assignee_id !== f.assignee_id) {
    if (input.assignee_id !== null && !(await repo.teamByRole(f.client_id)).some((m) => m.user_id === input.assignee_id)) {
      throw new AppError("VALIDATION_ERROR", "Pick someone on this client's team", { fieldErrors: { assignee_id: ["Pick someone on this client's team"] } });
    }
    fields.assignee_id = input.assignee_id;
    changes.push("owner changed");
  }
  if (input.handled_by && input.handled_by !== f.handled_by) {
    fields.handled_by = input.handled_by;
    fields.handled_by_locked = 1; // chosen for this filing: settings and package changes leave it alone
    if (input.handled_by === "client") fields.assignee_id = null;
    changes.push(input.handled_by === "client" ? "client files this" : "our team files this");
  }
  if (input.notes !== undefined && input.notes !== f.notes) {
    fields.notes = input.notes;
    changes.push("notes");
  }
  if (input.due_date && input.due_date !== f.due_date) {
    if (!input.due_change_reason) throw new AppError("VALIDATION_ERROR", "Give a reason (e.g. the notification extending it)", { fieldErrors: { due_change_reason: ["Give a reason"] } });
    Object.assign(fields, { due_date: input.due_date, due_change_reason: input.due_change_reason });
    changes.push(`due date ${f.due_date} → ${input.due_date} (${input.due_change_reason})`);
  }
  if (!changes.length) return getFiling(actor, id);
  await withTransaction(async (conn) => {
    await repo.updateFiling(id, fields, conn);
    await mirrorFiling(id, conn);
    await recordAudit(actor, { action: "Filing updated", entityType: "ComplianceFiling", entityId: id, clientId: f.client_id, details: `${describe(f.rule_code).rule_name} ${f.period_label}: ${changes.join("; ")}` }, conn);
  });
  return getFiling(actor, id);
}

/** Marks a filing done. The acknowledgement number (ARN / ack / SRN) is required. */
export async function fileFiling(actor: AuthUser, id: number, input: FileInput) {
  const f = await requireFiling(actor, id);
  if (f.status === "not_applicable") throw AppError.conflict("This filing is marked not applicable");
  assertProof(f, input);
  await withTransaction(async (conn) => {
    await repo.updateFiling(id, { status: "filed", filed_on: input.filed_on, filed_by: actor.id, acknowledgement_no: input.acknowledgement_no, amount_paid: input.amount_paid ?? null, proof_pending_reason: f.proof_document_id ? null : input.proof_pending_reason!, ...(input.notes ? { notes: input.notes } : {}) }, conn);
    await mirrorFiling(id, conn);
    await recordAudit(actor, { action: "Filing filed", entityType: "ComplianceFiling", entityId: id, clientId: f.client_id, details: `${describe(f.rule_code).rule_name} ${f.period_label} · ack ${input.acknowledgement_no}${f.proof_document_id ? " · proof attached" : ` · proof pending: ${input.proof_pending_reason}`}` }, conn);
  });
  await notifyFiled(f, input.acknowledgement_no, input.filed_on);
  return getFiling(actor, id);
}

// ── Per-client settings ──

export async function getClientSettings(actor: AuthUser, clientId: number) {
  await requireClientAccess(actor, clientId);
  const row = await repo.profile(clientId);
  if (!row) throw AppError.notFound("Client");
  const rules = await resolveRules(clientId, row);
  const team = rules[0]?.team ?? [];
  const off = rules.filter((r) => !r.enabled);
  const stale = await repo.openFilingsFor(clientId, off.map((r) => r.rule.code));
  const offBy = new Map(off.map((r) => [r.rule.code, r]));
  return {
    profile: {
      business_type: row.business_type, state: row.state, gstin_status: row.gstin_status, tan_status: row.tan_status,
      professional_tax_status: row.professional_tax_status, annual_turnover: row.annual_turnover == null ? null : Number(row.annual_turnover),
      gst_filing_frequency: row.gst_filing_frequency, tax_audit_applicable: !!row.tax_audit_applicable, agm_date: row.agm_date,
      pf_status: row.pf_status, esi_status: row.esi_status,
    },
    rules: rules.map((r) => ({
      code: r.rule.code, name: r.rule.name, authority: r.rule.authority, authority_label: AUTHORITY_LABELS[r.rule.authority], description: r.rule.description,
      auto_applies: r.auto.applies, reason: r.auto.reason, enabled: r.enabled, enabled_override: r.setting?.enabled == null ? null : !!r.setting.enabled,
      engaged: r.engaged, handled_by: r.handledBy, handled_by_override: r.setting?.handled_by ?? null, assignee_id: r.assignee, assignee_override: r.setting?.assignee_id ?? null,
    })),
    team: dedupe(team),
    can_edit: isAdmin(actor) || team.some((m) => m.user_id === actor.id && (m.team_role === "finance_manager" || m.team_role === "cfo")),
    /** Open filings of filing types that no longer apply (e.g. a registration was removed): left for a person to close. */
    stale_filings: stale.map((f) => ({
      id: f.id, rule_code: f.rule_code, rule_name: describe(f.rule_code).rule_name, period_label: f.period_label, due_date: f.due_date, status: f.status,
      overdue: f.due_date < today(), reason: offBy.get(f.rule_code)?.setting?.enabled === 0 ? "Switched off in settings" : (offBy.get(f.rule_code)?.auto.reason ?? "No longer applies"),
    })),
  };
}

/**
 * Marks chosen open filings of filing types that no longer apply as "Not applicable", with the reason in their
 * notes. Only filings the settings page lists as no longer applying can be closed; filed ones are never changed.
 */
export async function closeStaleFilings(actor: AuthUser, clientId: number, input: CloseStaleInput) {
  const current = await getClientSettings(actor, clientId);
  if (!current.can_edit) throw AppError.forbidden("Only admins and the client's finance manager or CFO can change this");
  const stale = new Map(current.stale_filings.map((f) => [f.id, f]));
  const ids = [...new Set(input.filing_ids)];
  if (ids.some((id) => !stale.has(id))) throw AppError.conflict("Some of these filings still apply or are already closed. Refresh and try again.");
  await withTransaction(async (conn) => {
    for (const id of ids) {
      const f = await repo.findFilingForUpdate(id, conn);
      if (!f || f.client_id !== clientId || !isOpen(f.status)) throw AppError.conflict("Some of these filings are already closed. Refresh and try again.");
      const note = `Not applicable: ${input.reason}`;
      await repo.updateFiling(id, { status: "not_applicable", notes: (f.notes ? `${f.notes}\n${note}` : note).slice(0, 1000) }, conn);
      await mirrorFiling(id, conn);
      await recordAudit(actor, { action: "Filing updated", entityType: "ComplianceFiling", entityId: id, clientId, details: `${describe(f.rule_code).rule_name} ${f.period_label}: ${STATUS_LABEL[f.status]} → ${STATUS_LABEL.not_applicable} (no longer applies: ${input.reason})` }, conn);
    }
  });
  return getClientSettings(actor, clientId);
}

/** Saves the client's compliance fields and rule overrides, then regenerates their filings. */
export async function saveClientSettings(actor: AuthUser, clientId: number, input: SettingsInput) {
  const current = await getClientSettings(actor, clientId);
  if (!current.can_edit) throw AppError.forbidden("Only admins and the client's finance manager or CFO can change this");
  await withTransaction(async (conn) => {
    await repo.saveProfileFields(clientId, input.profile, conn);
    for (const r of input.rules) {
      if (!RULE_BY_CODE.has(r.code)) continue;
      await repo.saveSetting(clientId, { rule_code: r.code, enabled: r.enabled == null ? null : r.enabled ? 1 : 0, handled_by: r.handled_by ?? null, assignee_id: r.assignee_id ?? null }, actor.id, conn);
    }
    await recordAudit(actor, { action: "Compliance settings saved", entityType: "Client", entityId: clientId, clientId }, conn);
  });
  await generateForClient(clientId);
  return getClientSettings(actor, clientId);
}

// ── Client portal ──

export async function clientView(clientId: number) {
  const rows = await repo.clientFilings(clientId, today());
  return { items: rows.map(toView) };
}

/** A company owner records a filing they handle themselves. */
export async function clientFile(actor: AuthUser, clientId: number, id: number, input: FileInput) {
  const f = await repo.findFiling(id);
  if (!f || f.client_id !== clientId) throw AppError.notFound("Filing");
  if (f.handled_by !== "client") throw AppError.conflict("Your accounting team files this one");
  if (!isOpen(f.status)) throw AppError.conflict("This filing is already closed");
  assertProof(f, input);
  await withTransaction(async (conn) => {
    await repo.updateFiling(id, { status: "filed", filed_on: input.filed_on, filed_by: actor.id, acknowledgement_no: input.acknowledgement_no, amount_paid: input.amount_paid ?? null, proof_pending_reason: f.proof_document_id ? null : input.proof_pending_reason! }, conn);
    await mirrorFiling(id, conn);
    await recordAudit(actor, { action: "Filing filed", entityType: "ComplianceFiling", entityId: id, clientId, details: `${describe(f.rule_code).rule_name} ${f.period_label} · ack ${input.acknowledgement_no}${f.proof_document_id ? " · proof attached" : ` · proof pending: ${input.proof_pending_reason}`} (by the client)` }, conn);
  });
  return clientView(clientId);
}

/** Firm-wide counts (admin dashboard). */
export async function firmCounts() {
  const s = await repo.summary({ sql: "1 = 1", params: [] }, { sql: "1 = 1", params: [] }, today());
  const n = (v: string | undefined) => Number(v ?? 0);
  return { overdue: n(s?.overdue), week: n(s?.week), waiting: n(s?.waiting), unassigned: n(s?.unassigned), filed_month: n(s?.filed_month) };
}

/** No silent "filed": either a proof file is attached, or the reason it isn't available yet is given. */
function assertProof(f: repo.FilingRow, input: FileInput) {
  if (f.proof_document_id || input.proof_pending_reason) return;
  const message = "Attach the proof (acknowledgement or challan), or say why it isn't available yet";
  throw new AppError("VALIDATION_ERROR", message, { fieldErrors: { proof_pending_reason: [message] } });
}

/** "Waiting on client" with a real document request (the client gets it in Document Requests). */
export async function requestDocuments(actor: AuthUser, id: number, input: RequestDocumentsInput) {
  const f = await requireFiling(actor, id);
  await requestFromClient(actor, f, { description: input.description, due_date: input.due_date ?? null });
  return getFiling(actor, id);
}

/** Staff attach proof (before or after marking filed). */
export async function addProof(actor: AuthUser, id: number, file: Express.Multer.File) {
  const f = await requireFiling(actor, id);
  if (f.status === "not_applicable") throw AppError.conflict("This filing is marked not applicable");
  await storeProof(actor, f, file);
  return getFiling(actor, id);
}

/** A company owner attaches proof for a filing they handle. */
export async function clientAddProof(actor: AuthUser, clientId: number, id: number, file: Express.Multer.File) {
  const f = await repo.findFiling(id);
  if (!f || f.client_id !== clientId) throw AppError.notFound("Filing");
  if (f.handled_by !== "client") throw AppError.conflict("Your accounting team files this one");
  await storeProof(actor, f, file);
  return clientView(clientId);
}
