import type { PoolConnection } from "mysql2/promise";
import { execute, pool, query, queryOne } from "../../database/connection.js";
import type { CustomFieldDefinition, EntityType, FieldOption, FieldSettings, FieldType } from "./custom-field.types.js";

type Db = PoolConnection | typeof pool;

interface DefinitionRow {
  id: number;
  field_key: string;
  label: string;
  field_type: FieldType;
  help_text: string | null;
  is_required: number | boolean;
  settings: FieldSettings | string | null;
  position: number;
  archived_at: string | null;
  updated_at: string;
}
interface OptionRow {
  id: number;
  field_id: number;
  label: string;
  position: number;
  archived_at: string | null;
}

const COLUMNS = "id, field_key, label, field_type, help_text, is_required, settings, position, archived_at, updated_at";

function parseSettings(v: FieldSettings | string | null): FieldSettings {
  if (v == null) return {};
  return typeof v === "string" ? (JSON.parse(v) as FieldSettings) : v;
}

function toOption(o: OptionRow): FieldOption {
  return { id: Number(o.id), label: o.label, position: o.position, archived: o.archived_at !== null };
}

function toDefinition(r: DefinitionRow, options: FieldOption[]): CustomFieldDefinition {
  return {
    id: Number(r.id),
    key: r.field_key,
    label: r.label,
    type: r.field_type,
    help_text: r.help_text,
    required: Boolean(r.is_required),
    settings: parseSettings(r.settings),
    options,
    position: r.position,
    archived: r.archived_at !== null,
    archived_at: r.archived_at,
    updated_at: r.updated_at,
  };
}

async function optionsFor(fieldIds: number[], db: Db): Promise<Map<number, FieldOption[]>> {
  const map = new Map<number, FieldOption[]>();
  if (fieldIds.length === 0) return map;
  const rows = await query<OptionRow>(
    "SELECT id, field_id, label, position, archived_at FROM custom_field_options WHERE field_id IN (?) ORDER BY position, id",
    [fieldIds as unknown as number],
    db,
  );
  for (const o of rows) {
    const list = map.get(Number(o.field_id)) ?? [];
    list.push(toOption(o));
    map.set(Number(o.field_id), list);
  }
  return map;
}

/** Active fields by position, then archived fields, most recently archived first. */
export async function listDefinitions(entity: EntityType, includeArchived: boolean, db: Db = pool): Promise<CustomFieldDefinition[]> {
  const rows = await query<DefinitionRow>(
    `SELECT ${COLUMNS} FROM custom_field_definitions
      WHERE entity_type = ? ${includeArchived ? "" : "AND archived_at IS NULL"}
      ORDER BY (archived_at IS NOT NULL), CASE WHEN archived_at IS NULL THEN position END, archived_at DESC, id DESC`,
    [entity],
    db,
  );
  const opts = await optionsFor(
    rows.map((r) => Number(r.id)),
    db,
  );
  return rows.map((r) => toDefinition(r, opts.get(Number(r.id)) ?? []));
}

export async function findDefinition(id: number, db: Db = pool, forUpdate = false): Promise<CustomFieldDefinition | null> {
  const row = await queryOne<DefinitionRow>(`SELECT ${COLUMNS} FROM custom_field_definitions WHERE id = ?${forUpdate ? " FOR UPDATE" : ""}`, [id], db);
  if (!row) return null;
  const opts = await optionsFor([Number(row.id)], db);
  return toDefinition(row, opts.get(Number(row.id)) ?? []);
}

export async function countActive(entity: EntityType, db: Db = pool): Promise<number> {
  const row = await queryOne<{ n: number }>("SELECT COUNT(*) AS n FROM custom_field_definitions WHERE entity_type = ? AND archived_at IS NULL", [entity], db);
  return Number(row?.n ?? 0);
}

export interface LockedRow {
  id: number;
  position: number;
  archived: boolean;
}

/**
 * Locks every definition row of the entity, so concurrent creates, restores and reorders serialise. Call it first in
 * the transaction; derive the active count and the highest position from these rows, not from later plain reads.
 */
export async function lockEntity(entity: EntityType, db: Db): Promise<LockedRow[]> {
  const rows = await query<{ id: number; position: number; archived_at: string | null }>(
    "SELECT id, position, archived_at FROM custom_field_definitions WHERE entity_type = ? ORDER BY id FOR UPDATE",
    [entity],
    db,
  );
  return rows.map((r) => ({ id: Number(r.id), position: r.position, archived: r.archived_at !== null }));
}

export async function entityOf(id: number, db: Db = pool): Promise<EntityType | null> {
  const row = await queryOne<{ entity_type: EntityType }>("SELECT entity_type FROM custom_field_definitions WHERE id = ?", [id], db);
  return row?.entity_type ?? null;
}

/** Every key ever used, archived included: keys are never reused. */
export async function takenKeys(entity: EntityType, db: Db = pool): Promise<Set<string>> {
  const rows = await query<{ field_key: string }>("SELECT field_key FROM custom_field_definitions WHERE entity_type = ?", [entity], db);
  return new Set(rows.map((r) => r.field_key));
}

export interface InsertDefinition {
  entity: EntityType;
  key: string;
  label: string;
  type: FieldType;
  helpText: string | null;
  required: boolean;
  settings: FieldSettings;
  position: number;
  createdBy: number | null;
}

export async function insertDefinition(d: InsertDefinition, db: Db = pool): Promise<number> {
  const res = await execute(
    `INSERT INTO custom_field_definitions (entity_type, field_key, label, field_type, help_text, is_required, settings, position, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [d.entity, d.key, d.label, d.type, d.helpText, d.required, JSON.stringify(d.settings), d.position, d.createdBy],
    db,
  );
  return res.insertId;
}

export interface DefinitionChanges {
  label: string;
  helpText: string | null;
  required: boolean;
  settings: FieldSettings;
}

export async function updateDefinition(id: number, c: DefinitionChanges, db: Db = pool): Promise<void> {
  await execute(
    "UPDATE custom_field_definitions SET label = ?, help_text = ?, is_required = ?, settings = ? WHERE id = ?",
    [c.label, c.helpText, c.required, JSON.stringify(c.settings), id],
    db,
  );
}

/** Archiving keeps the position as it was; restoring passes the new (last) position. */
export async function setArchived(id: number, archived: boolean, position: number | null, db: Db = pool): Promise<void> {
  if (archived) {
    await execute("UPDATE custom_field_definitions SET archived_at = UTC_TIMESTAMP() WHERE id = ?", [id], db);
  } else {
    await execute("UPDATE custom_field_definitions SET archived_at = NULL, position = COALESCE(?, position) WHERE id = ?", [position, id], db);
  }
}

export interface OptionWrite {
  id?: number;
  label: string;
  archived: boolean;
  position: number;
}

/**
 * Updates existing options (by id) and inserts new ones. An option already archived keeps its original archive time.
 * uq_cfo_label is checked per statement, so existing options being relabelled first move to a temporary unique label;
 * that lets labels swap (Gold and Silver) or be reused by a new option in the same save.
 */
export async function upsertOptions(fieldId: number, options: OptionWrite[], db: Db = pool): Promise<void> {
  const existing = options.filter((o) => o.id !== undefined);
  for (const o of existing) {
    await execute("UPDATE custom_field_options SET label = CONCAT(CHAR(1), id) WHERE id = ? AND field_id = ?", [o.id!, fieldId], db);
  }
  for (const o of existing) {
    await execute(
      `UPDATE custom_field_options
          SET label = ?, position = ?,
              archived_at = CASE WHEN ? THEN COALESCE(archived_at, UTC_TIMESTAMP()) ELSE NULL END
        WHERE id = ? AND field_id = ?`,
      [o.label, o.position, o.archived, o.id!, fieldId],
      db,
    );
  }
  for (const o of options.filter((x) => x.id === undefined)) {
    await execute(
      `INSERT INTO custom_field_options (field_id, label, position, archived_at)
       VALUES (?, ?, ?, ${o.archived ? "UTC_TIMESTAMP()" : "NULL"})`,
      [fieldId, o.label, o.position],
      db,
    );
  }
}

export async function setPositions(ids: number[], db: Db = pool): Promise<void> {
  for (let i = 0; i < ids.length; i++) {
    await execute("UPDATE custom_field_definitions SET position = ? WHERE id = ?", [i + 1, ids[i]], db);
  }
}
