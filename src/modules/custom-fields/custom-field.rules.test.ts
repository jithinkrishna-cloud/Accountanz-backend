import { describe, expect, it } from "vitest";
import cases from "./__fixtures__/value-cases.json" with { type: "json" };
import {
  buildValueSchema,
  fieldKeyFrom,
  normalizeSettings,
  presentValue,
  rawToColumns,
  rowToRaw,
  settingsSchema,
} from "./custom-field.rules.js";
import { FIELD_TYPES, type CustomFieldDefinition, type FieldType, type StaffOption, type ValueRow } from "./custom-field.types.js";

interface Case {
  name: string;
  definition: { type: FieldType; settings?: Record<string, unknown>; options?: boolean; required?: boolean };
  value: unknown;
  valid: boolean;
}

function makeDef(partial: Partial<CustomFieldDefinition> & { type: FieldType }): CustomFieldDefinition {
  return {
    id: 1,
    key: "f",
    label: "Field",
    help_text: null,
    required: false,
    settings: {},
    options: [],
    position: 0,
    archived: false,
    archived_at: null,
    updated_at: "2026-01-01 00:00:00",
    ...partial,
  };
}

function fromCase(c: Case): CustomFieldDefinition {
  return makeDef({
    type: c.definition.type,
    required: c.definition.required ?? false,
    settings: normalizeSettings(c.definition.type, c.definition.settings),
    options: c.definition.options
      ? [
          { id: 10, label: "Low", position: 0, archived: false },
          { id: 11, label: "Old", position: 1, archived: true },
        ]
      : [],
  });
}

const ctx = { activeStaffIds: new Set([7]) };

function row(over: Partial<ValueRow>): ValueRow {
  return {
    field_id: 1,
    value_text: null,
    value_number: null,
    value_date: null,
    value_bool: null,
    value_option_id: null,
    value_user_id: null,
    updated_at: "2026-01-01 00:00:00",
    updated_by_name: "Asha",
    ...over,
  };
}

describe("value cases (shared with the frontend)", () => {
  it.each(cases as Case[])("value case: $name", (c) => {
    expect(buildValueSchema(fromCase(c), ctx).safeParse(c.value).success).toBe(c.valid);
  });

  it("error messages never contain the submitted value", () => {
    for (const c of (cases as Case[]).filter((x) => !x.valid)) {
      const r = buildValueSchema(fromCase(c), ctx).safeParse(c.value);
      expect(r.success).toBe(false);
      if (r.success) continue;
      const needle = String(c.value);
      if (needle.length <= 2) continue;
      expect(JSON.stringify(r.error.issues), c.name).not.toContain(needle);
    }
  });

  it("normalises -0 to 0", () => {
    const def = makeDef({ type: "number", settings: { decimals: 2, min: null, max: null } });
    expect(Object.is(buildValueSchema(def, ctx).parse(-0), 0)).toBe(true);
    expect(Object.is(rawToColumns("number", -0).value_number, 0)).toBe(true);
  });

  it("trims text and turns empty into null", () => {
    const def = makeDef({ type: "text", settings: normalizeSettings("text", null) });
    expect(buildValueSchema(def, ctx).parse("  hi  ")).toBe("hi");
    expect(buildValueSchema(def, ctx).parse("  ")).toBeNull();
  });
});

describe("presentValue", () => {
  const staff = new Map<number, StaffOption>([
    [7, { id: 7, full_name: "Asha Rao", role: "admin", active: true }],
    [8, { id: 8, full_name: "Ravi Iyer", role: "accountant", active: false }],
  ]);

  it("presentValue formats and flags", () => {
    const num = makeDef({ type: "number", settings: { decimals: 2, min: null, max: null } });
    expect(presentValue(num, row({ value_number: 1250000 }), staff).display).toBe("12,50,000.00");

    const date = makeDef({ type: "date" });
    expect(presentValue(date, row({ value_date: "2027-03-31" }), staff).display).toBe("31-03-2027");

    const chk = makeDef({ type: "checkbox" });
    const absent = presentValue(chk, null, staff);
    expect(absent.value).toBe(false);
    expect(absent.display).toBe("No");
    expect(presentValue(chk, row({ value_bool: 1 }), staff)).toMatchObject({ value: true, display: "Yes" });

    const dd = makeDef({
      type: "dropdown",
      options: [{ id: 11, label: "Old", position: 0, archived: true }],
    });
    const ddv = presentValue(dd, row({ value_option_id: 11 }), staff);
    expect(ddv.display).toBe("Old");
    expect(ddv.flags).toEqual(["archived_option"]);

    const st = makeDef({ type: "staff" });
    const stv = presentValue(st, row({ value_user_id: 8 }), staff);
    expect(stv.display).toBe("Ravi Iyer");
    expect(stv.flags).toEqual(["inactive_user"]);
    expect(presentValue(st, row({ value_user_id: 7 }), staff).flags).toEqual([]);

    const txt = makeDef({ type: "text", settings: { max_length: 3 } });
    const txv = presentValue(txt, row({ value_text: "abcdef" }), staff);
    expect(txv.flags).toEqual(["out_of_rules"]);
    expect(txv.updated_by).toBe("Asha");
  });

  it("returns an empty value for a missing row on non-checkbox types", () => {
    expect(presentValue(makeDef({ type: "text" }), null, staff)).toMatchObject({ value: null, display: null, flags: [] });
  });
});

describe("fieldKeyFrom", () => {
  it("generates ASCII snake keys and de-duplicates", () => {
    expect(fieldKeyFrom("Risk rating", new Set())).toBe("risk_rating");
    expect(fieldKeyFrom("Résumé #1", new Set())).toBe("resume_1");
    expect(fieldKeyFrom("Risk rating", new Set(["risk_rating"]))).toBe("risk_rating_2");
    expect(fieldKeyFrom("Risk rating", new Set(["risk_rating", "risk_rating_2"]))).toBe("risk_rating_3");
    expect(fieldKeyFrom("x".repeat(100), new Set()).length).toBe(64);
  });
});

describe("rawToColumns", () => {
  const samples: Record<FieldType, string | number | boolean> = {
    text: "hi",
    number: 1.5,
    date: "2026-03-31",
    dropdown: 10,
    checkbox: false,
    staff: 7,
  };
  it.each(FIELD_TYPES)("rawToColumns sets exactly one column for %s", (type) => {
    const cols = rawToColumns(type, samples[type]);
    expect(Object.values(cols).filter((v) => v !== null)).toHaveLength(1);
  });

  it("round-trips through rowToRaw", () => {
    expect(rowToRaw("checkbox", row({ value_bool: 1 }))).toBe(true);
    expect(rowToRaw("checkbox", row({ value_bool: 0 }))).toBe(false);
    expect(rowToRaw("number", row({ value_number: 3.25 }))).toBe(3.25);
  });
});

describe("settings", () => {
  it("applies defaults and drops foreign keys", () => {
    expect(normalizeSettings("text", { decimals: 3 })).toEqual({ max_length: 255 });
    expect(normalizeSettings("number", { max_length: 5 })).toEqual({ decimals: 2, min: null, max: null });
    expect(normalizeSettings("date", { decimals: 1 })).toEqual({});
  });
  it("validates ranges", () => {
    expect(settingsSchema("number").safeParse({ decimals: 2, min: 5, max: 1 }).success).toBe(false);
    expect(settingsSchema("number").safeParse({ decimals: 5, min: null, max: null }).success).toBe(false);
    expect(settingsSchema("number").safeParse({ decimals: 2, min: 1, max: 5 }).success).toBe(true);
    expect(settingsSchema("text").safeParse({ max_length: 256 }).success).toBe(false);
    expect(settingsSchema("text").safeParse({ max_length: 100 }).success).toBe(true);
  });
});
