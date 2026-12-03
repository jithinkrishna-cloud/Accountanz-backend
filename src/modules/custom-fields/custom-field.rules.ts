import { z } from "zod";
import {
  LIMITS,
  type CustomFieldDefinition,
  type CustomFieldValue,
  type FieldSettings,
  type FieldType,
  type RawValue,
  type StaffOption,
  type ValueColumns,
  type ValueFlag,
  type ValueRow,
} from "./custom-field.types.js";

/* ---------- settings ---------- */

export function normalizeSettings(type: FieldType, input: FieldSettings | null | undefined): FieldSettings {
  const s = input ?? {};
  if (type === "text") return { max_length: s.max_length ?? LIMITS.textMaxLength };
  if (type === "number") {
    return { decimals: s.decimals ?? 2, min: s.min ?? null, max: s.max ?? null };
  }
  return {};
}

export function settingsSchema(type: FieldType): z.ZodType<FieldSettings> {
  if (type === "text") {
    return z
      .object({ max_length: z.number().int().min(1).max(LIMITS.textMaxLength) })
      .strict() as unknown as z.ZodType<FieldSettings>;
  }
  if (type === "number") {
    const bound = z.number().gt(-LIMITS.numberAbsLimit).lt(LIMITS.numberAbsLimit).nullable();
    return z
      .object({ decimals: z.number().int().min(0).max(LIMITS.decimalsMax), min: bound, max: bound })
      .strict()
      .refine((s) => s.min === null || s.max === null || s.min <= s.max, {
        message: "Minimum must not be greater than maximum",
        path: ["min"],
      }) as unknown as z.ZodType<FieldSettings>;
  }
  return z.object({}).strict() as unknown as z.ZodType<FieldSettings>;
}

/* ---------- value validation ---------- */

export function formatDate(iso: string): string {
  const [y, m, d] = iso.split("-");
  return `${d}-${m}-${y}`;
}

function isRealDate(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

const DATE_MESSAGE = `Enter a date between ${formatDate(LIMITS.dateMin)} and ${formatDate(LIMITS.dateMax)}`;

type Checked = { ok: true; value: RawValue } | { ok: false; message: string };
const fail = (message: string): Checked => ({ ok: false, message });
const pass = (value: RawValue): Checked => ({ ok: true, value });

// Messages name the rule only. Never put the submitted value in a message.
function checkValue(def: CustomFieldDefinition, v: unknown, activeStaffIds: ReadonlySet<number>): Checked {
  if (v === null) return pass(null);
  switch (def.type) {
    case "text": {
      if (typeof v !== "string") return fail("Enter text");
      const t = v.trim();
      if (t === "") return pass(null);
      const max = def.settings.max_length ?? LIMITS.textMaxLength;
      if (t.length > max) return fail(`Use at most ${max} characters`);
      return pass(t);
    }
    case "number": {
      if (typeof v !== "number") return fail("Enter a number");
      if (!Number.isFinite(v)) return fail("Enter a finite number");
      if (Math.abs(v) >= LIMITS.numberAbsLimit) return fail("Number is too large");
      const d = def.settings.decimals ?? 2;
      if (Number(v.toFixed(d)) !== v) {
        return fail(d === 0 ? "Use a whole number" : `Use at most ${d} decimal places`);
      }
      const { min, max } = def.settings;
      if (min != null && v < min) return fail(`Enter a number of at least ${min}`);
      if (max != null && v > max) return fail(`Enter a number of at most ${max}`);
      return pass(v === 0 ? 0 : v); // normalise -0 to 0
    }
    case "date": {
      if (typeof v !== "string" || !isRealDate(v)) return fail(DATE_MESSAGE);
      if (v < LIMITS.dateMin || v > LIMITS.dateMax) return fail(DATE_MESSAGE);
      return pass(v);
    }
    case "dropdown": {
      if (typeof v !== "number" || !def.options.some((o) => o.id === v && !o.archived)) {
        return fail("Choose an active option");
      }
      return pass(v);
    }
    case "checkbox": {
      if (typeof v !== "boolean") return fail("Choose Yes or No");
      return pass(v);
    }
    case "staff": {
      if (typeof v !== "number" || !activeStaffIds.has(v)) return fail("Choose an active staff member");
      return pass(v);
    }
  }
}

export function buildValueSchema(
  def: CustomFieldDefinition,
  ctx: { activeStaffIds: ReadonlySet<number> },
): z.ZodType<RawValue> {
  return z.unknown().transform((v, c): RawValue => {
    const r = checkValue(def, v, ctx.activeStaffIds);
    if (!r.ok) {
      c.addIssue({ code: "custom", message: r.message });
      return z.NEVER;
    }
    return r.value;
  }) as unknown as z.ZodType<RawValue>;
}

/* ---------- row <-> value ---------- */

export function rowToRaw(type: FieldType, row: ValueRow): RawValue {
  switch (type) {
    case "text":
      return row.value_text;
    case "number":
      return row.value_number;
    case "date":
      return row.value_date;
    case "dropdown":
      return row.value_option_id;
    case "checkbox":
      return row.value_bool === null ? null : Boolean(row.value_bool);
    case "staff":
      return row.value_user_id;
  }
}

export function rawToColumns(type: FieldType, value: Exclude<RawValue, null>): ValueColumns {
  const cols: ValueColumns = {
    value_text: null,
    value_number: null,
    value_date: null,
    value_bool: null,
    value_option_id: null,
    value_user_id: null,
  };
  switch (type) {
    case "text":
      cols.value_text = value as string;
      break;
    case "number":
      cols.value_number = (value as number) === 0 ? 0 : (value as number); // normalise -0
      break;
    case "date":
      cols.value_date = value as string;
      break;
    case "dropdown":
      cols.value_option_id = value as number;
      break;
    case "checkbox":
      cols.value_bool = value as boolean;
      break;
    case "staff":
      cols.value_user_id = value as number;
      break;
  }
  return cols;
}

/* ---------- presentation ---------- */

function formatNumber(v: number, decimals: number): string {
  return new Intl.NumberFormat("en-IN", { minimumFractionDigits: decimals, maximumFractionDigits: decimals }).format(v);
}

export function presentValue(
  def: CustomFieldDefinition,
  row: ValueRow | null,
  staff: ReadonlyMap<number, StaffOption>,
): CustomFieldValue {
  const base = { field_id: def.id, updated_at: row?.updated_at ?? null, updated_by: row?.updated_by_name ?? null };
  const raw = row ? rowToRaw(def.type, row) : null;

  // An absent row means false for a checkbox.
  if (def.type === "checkbox") {
    const b = raw === true;
    return { ...base, value: b, display: b ? "Yes" : "No", flags: [] };
  }
  if (raw === null) return { ...base, value: null, display: null, flags: [] };

  const flags: ValueFlag[] = [];
  let display: string | null = null;

  if (def.type === "text") display = raw as string;
  else if (def.type === "number") display = formatNumber(raw as number, def.settings.decimals ?? 2);
  else if (def.type === "date") display = formatDate(raw as string);
  else if (def.type === "dropdown") {
    const opt = def.options.find((o) => o.id === raw);
    display = opt?.label ?? null;
    if (opt?.archived) flags.push("archived_option");
  } else if (def.type === "staff") {
    const s = staff.get(raw as number);
    display = s?.full_name ?? null;
    if (s && !s.active) flags.push("inactive_user");
  }

  // Re-check today's rules, ignoring the archived-option and inactive-staff checks (they have their own flags).
  const relaxed: CustomFieldDefinition = { ...def, options: def.options.map((o) => ({ ...o, archived: false })) };
  const staffIds = def.type === "staff" ? new Set([raw as number]) : new Set<number>();
  if (!buildValueSchema(relaxed, { activeStaffIds: staffIds }).safeParse(raw).success) flags.push("out_of_rules");

  return { ...base, value: raw, display, flags };
}

/* ---------- keys ---------- */

export function fieldKeyFrom(label: string, taken: ReadonlySet<string>): string {
  let base = label
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64)
    .replace(/_+$/g, "");
  if (!base) base = "field";
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const suffix = `_${n}`;
    const key = base.slice(0, 64 - suffix.length) + suffix;
    if (!taken.has(key)) return key;
  }
}
