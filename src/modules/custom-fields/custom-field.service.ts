import { withTransaction } from "../../database/connection.js";
import { AppError } from "../../utils/app-error.js";
import type { AuthUser } from "../../types/auth.types.js";
import { requireClientAccess } from "../access/client-access.js";
import { recordAudit } from "../audit/audit.service.js";
import { definitionAuditEntry, definitionChangeSummary, reorderAuditEntry, valueAuditEntry, valueOperation } from "./custom-field.audit.js";
import * as repo from "./custom-field.repository.js";
import { buildValueSchema, fieldKeyFrom, normalizeSettings, presentValue, rawToColumns, rowToRaw, settingsSchema } from "./custom-field.rules.js";
import {
  LIMITS,
  type CustomFieldDefinition,
  type CustomFieldValue,
  type EntityType,
  type RawValue,
  type StaffOption,
  type ValueOperation,
  type ValueRow,
} from "./custom-field.types.js";
import type { DefinitionCreateInput, DefinitionPatchInput } from "./custom-field.validation.js";

const TOO_MANY_FIELDS = `You can have up to ${LIMITS.activeFields} active custom fields`;
const DUPLICATE_LABEL = "A field with this name already exists";
const DUPLICATE_OPTIONS = "Option names must be different";

function invalid(field: string, message: string): AppError {
  return new AppError("VALIDATION_ERROR", message, { fieldErrors: { [field]: [message] } });
}

function isDup(err: unknown, index: string): boolean {
  const e = err as { code?: string; message?: string };
  return e?.code === "ER_DUP_ENTRY" && String(e.message ?? "").includes(index);
}

/** Maps the unique-index violations (races, accent/case collisions the pre-checks can't see) to field errors. */
async function mapDuplicates<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (isDup(err, "uq_cfd_label") || isDup(err, "uq_cfd_key")) {
      throw new AppError("CONFLICT", DUPLICATE_LABEL, { fieldErrors: { label: [DUPLICATE_LABEL] } });
    }
    if (isDup(err, "uq_cfo_label")) throw invalid("options", DUPLICATE_OPTIONS);
    throw err;
  }
}

function assertDistinctLabels(labels: string[]): void {
  const seen = new Set<string>();
  for (const l of labels) {
    const k = l.trim().toLowerCase();
    if (seen.has(k)) throw invalid("options", DUPLICATE_OPTIONS);
    seen.add(k);
  }
}

async function mustFind(id: number, conn: Parameters<typeof repo.findDefinition>[1]): Promise<CustomFieldDefinition> {
  const def = await repo.findDefinition(id, conn, true);
  if (!def) throw AppError.notFound("Custom field");
  return def;
}

async function reload(id: number, conn: Parameters<typeof repo.findDefinition>[1]): Promise<CustomFieldDefinition> {
  const def = await repo.findDefinition(id, conn);
  if (!def) throw AppError.notFound("Custom field");
  return def;
}

export function listDefinitions(entity: EntityType, includeArchived: boolean): Promise<CustomFieldDefinition[]> {
  return repo.listDefinitions(entity, includeArchived);
}

export async function createDefinition(actor: AuthUser, input: DefinitionCreateInput): Promise<CustomFieldDefinition> {
  const options = input.options ?? [];
  assertDistinctLabels(options.map((o) => o.label));
  return withTransaction((conn) =>
    mapDuplicates(async () => {
      const active = (await repo.lockEntity(input.entity, conn)).filter((r) => !r.archived);
      if (active.length >= LIMITS.activeFields) throw new AppError("VALIDATION_ERROR", TOO_MANY_FIELDS);
      const key = fieldKeyFrom(input.label, await repo.takenKeys(input.entity, conn));
      const position = Math.max(0, ...active.map((r) => r.position)) + 1;
      const id = await repo.insertDefinition(
        {
          entity: input.entity,
          key,
          label: input.label,
          type: input.type,
          helpText: input.help_text ?? null,
          required: input.required,
          settings: normalizeSettings(input.type, input.settings),
          position,
          createdBy: actor.id,
        },
        conn,
      );
      if (input.type === "dropdown") {
        await repo.upsertOptions(
          id,
          options.map((o, i) => ({ label: o.label, archived: false, position: i + 1 })),
          conn,
        );
      }
      const created = await reload(id, conn);
      await recordAudit(actor, definitionAuditEntry("created", created), conn);
      return created;
    }),
  );
}

export async function updateDefinition(actor: AuthUser, id: number, input: DefinitionPatchInput): Promise<CustomFieldDefinition> {
  return withTransaction((conn) =>
    mapDuplicates(async () => {
      const before = await mustFind(id, conn);

      const required = input.required ?? before.required;
      if (before.type === "checkbox" && required) throw invalid("required", "A checkbox can't be required");

      let settings = before.settings;
      if (input.settings !== undefined) {
        const parsed = settingsSchema(before.type).safeParse(input.settings);
        if (!parsed.success) throw invalid("settings", parsed.error.issues[0]?.message ?? "Invalid settings");
        settings = normalizeSettings(before.type, parsed.data);
      }

      let optionWrites: repo.OptionWrite[] | null = null;
      if (input.options !== undefined) {
        if (before.type !== "dropdown") throw invalid("options", "Only dropdown fields have options");
        optionWrites = planOptions(before, input.options);
      }

      await repo.updateDefinition(
        id,
        {
          label: input.label ?? before.label,
          helpText: input.help_text === undefined ? before.help_text : input.help_text,
          required,
          settings,
        },
        conn,
      );
      if (optionWrites) await repo.upsertOptions(id, optionWrites, conn);

      const after = await reload(id, conn);
      const summary = definitionChangeSummary(before, after);
      if (summary !== "") await recordAudit(actor, definitionAuditEntry("updated", after, summary), conn);
      return after;
    }),
  );
}

function planOptions(before: CustomFieldDefinition, sent: NonNullable<DefinitionPatchInput["options"]>): repo.OptionWrite[] {
  const own = new Set(before.options.map((o) => o.id));
  const seen = new Set<number>();
  for (const o of sent) {
    if (o.id === undefined) continue;
    if (!own.has(o.id) || seen.has(o.id)) throw invalid("options", "Unknown option");
    seen.add(o.id);
  }
  if (before.options.some((o) => !seen.has(o.id))) throw invalid("options", "Options can't be removed. Archive them instead.");
  if (sent.length > LIMITS.options) throw invalid("options", `Up to ${LIMITS.options} options`);
  if (!sent.some((o) => !o.archived)) throw invalid("options", "Keep at least one active option");
  assertDistinctLabels(sent.map((o) => o.label));
  const current = new Map(before.options.map((o) => [o.id, o.archived]));
  // Leaving `archived` out keeps the option's current state.
  return sent.map((o, i) => ({
    ...(o.id === undefined ? {} : { id: o.id }),
    label: o.label,
    archived: o.archived ?? (o.id === undefined ? false : current.get(o.id)!),
    position: i + 1,
  }));
}

export async function archiveDefinition(actor: AuthUser, id: number): Promise<CustomFieldDefinition> {
  return withTransaction(async (conn) => {
    const before = await mustFind(id, conn);
    if (before.archived) return before;
    await repo.setArchived(id, true, null, conn);
    const after = await reload(id, conn);
    await recordAudit(actor, definitionAuditEntry("archived", after), conn);
    return after;
  });
}

export async function restoreDefinition(actor: AuthUser, id: number): Promise<CustomFieldDefinition> {
  return withTransaction(async (conn) => {
    const entity = await repo.entityOf(id, conn);
    if (!entity) throw AppError.notFound("Custom field");
    const active = (await repo.lockEntity(entity, conn)).filter((r) => !r.archived);
    const before = await mustFind(id, conn);
    if (!before.archived) return before;
    if (active.length >= LIMITS.activeFields) throw new AppError("VALIDATION_ERROR", TOO_MANY_FIELDS);
    const position = Math.max(0, ...active.map((r) => r.position)) + 1;
    await repo.setArchived(id, false, position, conn);
    const after = await reload(id, conn);
    await recordAudit(actor, definitionAuditEntry("restored", after), conn);
    return after;
  });
}

export async function reorderDefinitions(actor: AuthUser, entity: EntityType, ids: number[]): Promise<CustomFieldDefinition[]> {
  return withTransaction(async (conn) => {
    const locked = await repo.lockEntity(entity, conn);
    const activeIds = new Set(locked.filter((r) => !r.archived).map((r) => r.id));
    const active = await repo.listDefinitions(entity, false, conn);
    if (ids.length !== activeIds.size || new Set(ids).size !== ids.length || ids.some((i) => !activeIds.has(i))) {
      throw new AppError("VALIDATION_ERROR", "Send every active field exactly once");
    }
    await repo.setPositions(ids, conn);
    const labels = new Map(active.map((d) => [d.id, d.label]));
    await recordAudit(actor, reorderAuditEntry(ids.map((i) => labels.get(i)!)), conn);
    return repo.listDefinitions(entity, false, conn);
  });
}

/* ---------- client values ---------- */

export interface ClientCustomFields {
  fields: { definition: CustomFieldDefinition; value: CustomFieldValue }[];
  archived: { definition: CustomFieldDefinition; value: CustomFieldValue }[];
  missing_required: number;
}

type Db = Parameters<typeof repo.listValueRows>[1];

const CHECK_FIELDS = "Please check the highlighted fields";
const NOT_WRITABLE = "This field is archived or doesn't exist";
const REQUIRED = "This field is required";

/** Checkbox fields are never required (an absent row means "No"); archived fields never count. */
const countsAsRequired = (d: CustomFieldDefinition) => d.required && !d.archived && d.type !== "checkbox";

/** A value's stored raw form; for a checkbox an absent row means false (R4). */
function storedRaw(def: CustomFieldDefinition, row: ValueRow | undefined): RawValue {
  const raw = row ? rowToRaw(def.type, row) : null;
  return def.type === "checkbox" && raw === null ? false : raw;
}

async function readClientValues(clientId: number, db?: Db): Promise<ClientCustomFields> {
  const [defs, rows, staff] = await Promise.all([
    repo.listDefinitions("client", true, db),
    repo.listValueRows(clientId, db),
    repo.listStaff(db),
  ]);
  const byField = new Map(rows.map((r) => [r.field_id, r]));
  const staffMap = new Map(staff.map((s) => [s.id, s]));
  const entry = (d: CustomFieldDefinition) => ({ definition: d, value: presentValue(d, byField.get(d.id) ?? null, staffMap) });
  return {
    fields: defs.filter((d) => !d.archived).map(entry),
    archived: defs.filter((d) => d.archived && byField.has(d.id)).map(entry),
    missing_required: defs.filter((d) => countsAsRequired(d) && storedRaw(d, byField.get(d.id)) === null).length,
  };
}

export async function getClientValues(actor: AuthUser, clientId: number): Promise<ClientCustomFields> {
  await requireClientAccess(actor, clientId);
  if (!(await repo.clientExists(clientId))) throw AppError.notFound("Client");
  return readClientValues(clientId);
}

interface PlannedChange {
  def: CustomFieldDefinition;
  after: RawValue;
  op: ValueOperation;
}

/**
 * Saves a partial map of field id to raw value. Every rule is checked before anything is written. Values never reach
 * an error message, an audit entry or a log: errors name the field id and the rule, audit rows name the field.
 */
export async function saveClientValues(actor: AuthUser, clientId: number, values: Record<string, unknown>): Promise<ClientCustomFields> {
  await requireClientAccess(actor, clientId);
  return withTransaction(async (conn) => {
    // First statement: serialises concurrent saves on this client so the required check below is atomic.
    if (!(await repo.lockClient(clientId, conn))) throw AppError.notFound("Client");

    const [active, rows, staff] = await Promise.all([
      repo.listDefinitions("client", false, conn),
      repo.listValueRows(clientId, conn),
      repo.listStaff(conn),
    ]);
    const defs = new Map(active.map((d) => [d.id, d]));
    const stored = new Map(rows.map((r) => [r.field_id, r]));
    const activeStaffIds = new Set(staff.filter((s) => s.active).map((s) => s.id));

    const fieldErrors: Record<string, string[]> = {};
    const after = new Map<number, RawValue>();
    const changes: PlannedChange[] = [];
    for (const [key, sent] of Object.entries(values)) {
      // Canonical ids only: "01" must not reach field 1 a second time in the same request.
      const def = /^[1-9]\d*$/.test(key) ? defs.get(Number(key)) : undefined;
      if (!def) {
        fieldErrors[key] = [NOT_WRITABLE];
        continue;
      }
      const row = stored.get(def.id);
      const before = storedRaw(def, row);
      // Re-sending the stored value is a no-op, even when today's rules would reject it (archived option, inactive staff).
      if (row && sent === before) {
        after.set(def.id, before);
        continue;
      }
      const parsed = buildValueSchema(def, { activeStaffIds }).safeParse(sent);
      if (!parsed.success) {
        fieldErrors[key] = [parsed.error.issues[0]?.message ?? "Invalid value"];
        continue;
      }
      const next = parsed.data;
      after.set(def.id, next);
      // A checkbox with no row is already "No": clearing it changes nothing (R4).
      if (def.type === "checkbox" && !row && next === null) continue;
      const op = valueOperation(before, next);
      // With no stored row any change creates one (a checkbox going from the implicit "No" to true included).
      if (op) changes.push({ def, after: next, op: row ? op : "created" });
    }
    if (Object.keys(fieldErrors).length) throw new AppError("VALIDATION_ERROR", CHECK_FIELDS, { fieldErrors });

    for (const def of active) {
      if (!countsAsRequired(def)) continue;
      const value = after.has(def.id) ? after.get(def.id)! : storedRaw(def, stored.get(def.id));
      if (value === null) fieldErrors[String(def.id)] = [REQUIRED];
    }
    if (Object.keys(fieldErrors).length) throw new AppError("VALIDATION_ERROR", CHECK_FIELDS, { fieldErrors });

    for (const c of changes) {
      if (c.after === null) await repo.deleteValue(clientId, c.def.id, conn);
      else await repo.upsertValue(clientId, c.def.id, rawToColumns(c.def.type, c.after), actor.id, conn);
      await recordAudit(actor, valueAuditEntry(clientId, { id: c.def.id, label: c.def.label }, c.op), conn);
    }
    return readClientValues(clientId, conn);
  });
}

/** Active staff for the staff-field picker, by name. No emails. */
export async function listStaffOptions(): Promise<Omit<StaffOption, "active">[]> {
  return (await repo.listStaff()).filter((s) => s.active).map(({ id, full_name, role }) => ({ id, full_name, role }));
}
