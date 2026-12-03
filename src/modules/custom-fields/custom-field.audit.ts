import type { AuditEntry } from "../audit/audit.service.js";
import type { CustomFieldDefinition, FieldOption, FieldSettings, RawValue, ValueOperation } from "./custom-field.types.js";

/**
 * Pure audit wording for custom fields. Value entries never contain any part of an old or new
 * value; definition summaries may contain labels (firm configuration, not client data).
 */

export function valueOperation(before: RawValue, after: RawValue): ValueOperation | null {
  if (Object.is(before, after) || before === after) return null;
  if (before === null) return "created";
  if (after === null) return "cleared";
  return "updated";
}

export function valueAuditEntry(clientId: number, field: { id: number; label: string }, op: ValueOperation): AuditEntry {
  return {
    action: "Client custom field changed",
    entityType: "Client",
    entityId: clientId,
    clientId,
    details: `field_id=${field.id}; field="${field.label}"; operation=${op}`,
  };
}

export function definitionAuditEntry(
  kind: "created" | "updated" | "archived" | "restored",
  def: CustomFieldDefinition,
  summary?: string,
): AuditEntry {
  let details: string;
  if (kind === "created") details = `${def.label} (${def.type}, ${def.required ? "required" : "optional"})`;
  else if (kind === "updated") details = summary ?? "";
  else details = def.label;
  return { action: `Custom field ${kind}`, entityType: "CustomField", entityId: def.id, details };
}

export function reorderAuditEntry(labels: string[]): AuditEntry {
  return { action: "Custom fields reordered", entityType: "CustomField", entityId: null, details: labels.join(", ") };
}

function sameSettings(a: FieldSettings, b: FieldSettings): boolean {
  const ka = Object.keys(a).sort() as (keyof FieldSettings)[];
  const kb = Object.keys(b).sort() as (keyof FieldSettings)[];
  if (ka.length !== kb.length) return false;
  return ka.every((k, i) => k === kb[i] && Object.is(a[k], b[k]));
}

function orderedIds(options: FieldOption[], only: Set<number>): number[] {
  return options
    .filter((o) => only.has(o.id))
    .sort((x, y) => x.position - y.position)
    .map((o) => o.id);
}

export function definitionChangeSummary(before: CustomFieldDefinition, after: CustomFieldDefinition): string {
  const parts: string[] = [];
  if (before.label !== after.label) parts.push(`label "${before.label}" → "${after.label}"`);
  if (before.required !== after.required) {
    parts.push(`required ${before.required ? "on" : "off"} → ${after.required ? "on" : "off"}`);
  }
  if ((before.help_text ?? null) !== (after.help_text ?? null)) parts.push("help text changed");
  if (!sameSettings(before.settings ?? {}, after.settings ?? {})) parts.push("settings changed");

  const beforeById = new Map(before.options.map((o) => [o.id, o]));
  const afterById = new Map(after.options.map((o) => [o.id, o]));
  const renamed: string[] = [];
  const archived: string[] = [];
  const restored: string[] = [];
  for (const o of after.options) {
    const prev = beforeById.get(o.id);
    if (!prev) {
      parts.push(`option added "${o.label}"`);
      continue;
    }
    if (prev.label !== o.label) renamed.push(`option renamed "${prev.label}" → "${o.label}"`);
    if (!prev.archived && o.archived) archived.push(`option archived "${o.label}"`);
    if (prev.archived && !o.archived) restored.push(`option restored "${o.label}"`);
  }
  parts.push(...renamed, ...archived, ...restored);

  const common = new Set([...beforeById.keys()].filter((id) => afterById.has(id)));
  const a = orderedIds(before.options, common);
  const b = orderedIds(after.options, common);
  if (a.some((id, i) => id !== b[i])) parts.push("options reordered");

  return parts.join("; ");
}
