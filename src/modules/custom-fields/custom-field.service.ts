import { withTransaction } from "../../database/connection.js";
import { AppError } from "../../utils/app-error.js";
import type { AuthUser } from "../../types/auth.types.js";
import { recordAudit } from "../audit/audit.service.js";
import { definitionAuditEntry, definitionChangeSummary, reorderAuditEntry } from "./custom-field.audit.js";
import * as repo from "./custom-field.repository.js";
import { fieldKeyFrom, normalizeSettings, settingsSchema } from "./custom-field.rules.js";
import { LIMITS, type CustomFieldDefinition, type EntityType } from "./custom-field.types.js";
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
