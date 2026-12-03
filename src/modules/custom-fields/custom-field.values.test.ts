import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthUser } from "../../types/auth.types.js";
import { AppError } from "../../utils/app-error.js";
import type { CustomFieldDefinition, StaffOption, ValueRow } from "./custom-field.types.js";

const m = vi.hoisted(() => ({
  conn: { tag: "tx" },
  requireClientAccess: vi.fn(),
  listDefinitions: vi.fn(),
  clientExists: vi.fn(),
  lockClient: vi.fn(),
  listValueRows: vi.fn(),
  upsertValue: vi.fn(),
  deleteValue: vi.fn(),
  listStaff: vi.fn(),
  recordAudit: vi.fn(),
}));

vi.mock("../../database/connection.js", () => ({ withTransaction: (fn: (c: unknown) => unknown) => fn(m.conn) }));
vi.mock("../audit/audit.service.js", () => ({ recordAudit: m.recordAudit }));
vi.mock("../access/client-access.js", () => ({ requireClientAccess: m.requireClientAccess }));
vi.mock("./custom-field.repository.js", () => ({
  listDefinitions: m.listDefinitions,
  clientExists: m.clientExists,
  lockClient: m.lockClient,
  listValueRows: m.listValueRows,
  upsertValue: m.upsertValue,
  deleteValue: m.deleteValue,
  listStaff: m.listStaff,
}));

const service = await import("./custom-field.service.js");
const { valuesBodySchema } = await import("./custom-field.validation.js");

const actor = { id: 7, email: "a@x.test", role: "bookkeeper" } as unknown as AuthUser;
const CLIENT = 55;

function def(id: number, over: Partial<CustomFieldDefinition>): CustomFieldDefinition {
  return {
    id,
    key: `f${id}`,
    label: `Field ${id}`,
    type: "text",
    help_text: null,
    required: false,
    settings: {},
    options: [],
    position: id,
    archived: false,
    archived_at: null,
    updated_at: "2026-12-01 10:00:00",
    ...over,
  };
}

const TEXT = def(1, { label: "Tax id", type: "text", settings: { max_length: 20 } });
const NUMBER = def(2, { label: "Turnover", type: "number", settings: { decimals: 0, min: null, max: null } });
const DATE = def(3, { label: "Year end", type: "date" });
const TIER = def(4, {
  label: "Tier",
  type: "dropdown",
  options: [
    { id: 41, label: "Platinum", position: 1, archived: false },
    { id: 42, label: "Bronzeish", position: 2, archived: false },
    { id: 43, label: "Retired tier", position: 3, archived: true },
  ],
});
const CHECK = def(5, { label: "Has GST", type: "checkbox" });
const STAFF = def(6, { label: "Partner", type: "staff" });
const REFERRAL = def(7, { label: "Referral", type: "text", required: true, settings: { max_length: 255 } });
const LEGACY = def(8, { label: "Legacy", type: "text", archived: true, archived_at: "2026-11-01 00:00:00" });
const REGION = def(9, { label: "Region", type: "dropdown", options: [{ id: 91, label: "North", position: 1, archived: false }] });
const ACTIVE = [TEXT, NUMBER, DATE, TIER, CHECK, STAFF, REFERRAL, REGION];
const ALL = [...ACTIVE, LEGACY];

const STAFF_LIST: StaffOption[] = [
  { id: 100, full_name: "Priya Sharma", role: "bookkeeper", active: true },
  { id: 101, full_name: "Ravi Kumar", role: "cfo", active: true },
  { id: 102, full_name: "Gone Person", role: "bookkeeper", active: false },
];

function row(field_id: number, cols: Partial<ValueRow>): ValueRow {
  return {
    field_id,
    value_text: null,
    value_number: null,
    value_date: null,
    value_bool: null,
    value_option_id: null,
    value_user_id: null,
    updated_at: "2026-12-02 09:00:00",
    updated_by_name: "Someone",
    ...cols,
  };
}

let rows: ValueRow[];

async function failure(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    return e as AppError & { details?: { fieldErrors?: Record<string, string[]> } };
  }
  throw new Error("expected rejection");
}

beforeEach(() => {
  vi.resetAllMocks();
  rows = [row(7, { value_text: "CA Mehta" })];
  m.requireClientAccess.mockResolvedValue(undefined);
  m.listDefinitions.mockImplementation(async (_e: string, includeArchived: boolean) => (includeArchived ? ALL : ACTIVE));
  m.clientExists.mockResolvedValue(true);
  m.lockClient.mockResolvedValue(true);
  m.listValueRows.mockImplementation(async () => rows);
  m.listStaff.mockResolvedValue(STAFF_LIST);
});

const save = (values: Record<string, unknown>) => service.saveClientValues(actor, CLIENT, values);

describe("access", () => {
  it("rejects get and save with NOT_FOUND when the client isn't accessible, without touching the repository", async () => {
    m.requireClientAccess.mockRejectedValue(AppError.notFound("Client"));
    await expect(service.getClientValues(actor, CLIENT)).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 });
    await expect(save({ "1": "x" })).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 });
    expect(m.requireClientAccess).toHaveBeenCalledWith(actor, CLIENT);
    for (const fn of [m.listDefinitions, m.clientExists, m.lockClient, m.listValueRows, m.upsertValue, m.deleteValue, m.listStaff, m.recordAudit]) {
      expect(fn).not.toHaveBeenCalled();
    }
  });

  it("404s when the client row doesn't exist (lockClient false) and writes nothing", async () => {
    m.lockClient.mockResolvedValue(false);
    await expect(save({ "1": "x" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(m.upsertValue).not.toHaveBeenCalled();
    expect(m.recordAudit).not.toHaveBeenCalled();
  });

  it("get 404s for a client that doesn't exist", async () => {
    m.clientExists.mockResolvedValue(false);
    await expect(service.getClientValues(actor, CLIENT)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("locks the client row before reading definitions or values", async () => {
    await save({ "1": "x" });
    expect(m.lockClient).toHaveBeenCalledWith(CLIENT, m.conn);
    const lockAt = m.lockClient.mock.invocationCallOrder[0];
    expect(lockAt).toBeLessThan(m.listDefinitions.mock.invocationCallOrder[0]);
    expect(lockAt).toBeLessThan(m.listValueRows.mock.invocationCallOrder[0]);
  });
});

describe("save rules", () => {
  it("rule 1: an archived or unknown field id is rejected with 400 naming each id", async () => {
    const e = await failure(save({ "8": "x", "999": "y", "1": "ok" }));
    expect(e.status).toBe(400);
    expect(e.code).toBe("VALIDATION_ERROR");
    expect(e.details?.fieldErrors).toEqual({
      "8": ["This field is archived or doesn't exist"],
      "999": ["This field is archived or doesn't exist"],
    });
    expect(m.upsertValue).not.toHaveBeenCalled();
    expect(m.recordAudit).not.toHaveBeenCalled();
  });

  it("a non-canonical key for an existing field (\"01\") is rejected in the service too, writing nothing", async () => {
    const e = await failure(save({ "1": "a", "01": "b" }));
    expect(e.status).toBe(400);
    expect(e.details?.fieldErrors).toEqual({ "01": ["This field is archived or doesn't exist"] });
    expect(m.upsertValue).not.toHaveBeenCalled();
    expect(m.recordAudit).not.toHaveBeenCalled();
  });

  it("rule 2: an option of another field, an archived option or an inactive staff member is rejected", async () => {
    const e = await failure(save({ "4": 91, "9": 41, "6": 102, "2": 1.5 }));
    expect(e.status).toBe(400);
    expect(e.details?.fieldErrors).toEqual({
      "4": ["Choose an active option"],
      "9": ["Choose an active option"],
      "6": ["Choose an active staff member"],
      "2": ["Use a whole number"],
    });
    const e2 = await failure(save({ "4": 43 }));
    expect(e2.details?.fieldErrors).toEqual({ "4": ["Choose an active option"] });
    expect(m.upsertValue).not.toHaveBeenCalled();
  });

  it("rule 3: a required field left empty by a request that didn't mention it is rejected, naming it", async () => {
    rows = [];
    const e = await failure(save({ "1": "hello" }));
    expect(e.status).toBe(400);
    expect(e.details?.fieldErrors).toEqual({ "7": ["This field is required"] });
    expect(m.upsertValue).not.toHaveBeenCalled();
    expect(m.recordAudit).not.toHaveBeenCalled();
  });

  it("rule 3: clearing a required field (null or blank text) is rejected; filling it in the same request passes", async () => {
    expect((await failure(save({ "7": null }))).details?.fieldErrors).toEqual({ "7": ["This field is required"] });
    expect((await failure(save({ "7": "   " }))).details?.fieldErrors).toEqual({ "7": ["This field is required"] });
    rows = [];
    await save({ "7": "Walk-in" });
    expect(m.upsertValue).toHaveBeenCalledWith(CLIENT, 7, expect.objectContaining({ value_text: "Walk-in" }), actor.id, m.conn);
  });

  it("rule 3: field errors are reported before the required check", async () => {
    rows = [];
    const e = await failure(save({ "8": "x" }));
    expect(e.details?.fieldErrors).toEqual({ "8": ["This field is archived or doesn't exist"] });
  });

  it("rule 4: a value identical to the stored one is a no-op (no write, no audit)", async () => {
    rows = [row(7, { value_text: "CA Mehta" }), row(2, { value_number: 500 }), row(3, { value_date: "2027-03-31" }), row(4, { value_option_id: 41 })];
    await save({ "7": "  CA Mehta ", "2": 500, "3": "2027-03-31", "4": 41, "1": null });
    expect(m.upsertValue).not.toHaveBeenCalled();
    expect(m.deleteValue).not.toHaveBeenCalled();
    expect(m.recordAudit).not.toHaveBeenCalled();
  });

  it("rule 5: the response has the same shape as GET", async () => {
    const out = await save({ "1": "hello" });
    expect(Object.keys(out).sort()).toEqual(["archived", "fields", "missing_required"]);
    expect(out.fields.map((f) => f.definition.id)).toEqual(ACTIVE.map((d) => d.id));
    expect(m.listValueRows).toHaveBeenLastCalledWith(CLIENT, m.conn);
  });

  it("creates a new value with created audit, updates with updated audit", async () => {
    await save({ "1": "hello", "7": "Walk-in" });
    expect(m.upsertValue).toHaveBeenCalledWith(
      CLIENT,
      1,
      { value_text: "hello", value_number: null, value_date: null, value_bool: null, value_option_id: null, value_user_id: null },
      actor.id,
      m.conn,
    );
    expect(m.recordAudit).toHaveBeenCalledWith(actor, expect.objectContaining({ details: 'field_id=1; field="Tax id"; operation=created', clientId: CLIENT }), m.conn);
    expect(m.recordAudit).toHaveBeenCalledWith(actor, expect.objectContaining({ details: 'field_id=7; field="Referral"; operation=updated' }), m.conn);
    expect(m.recordAudit).toHaveBeenCalledTimes(2);
  });

  it("null clears: deleteValue and a cleared audit; null with no stored value is a no-op", async () => {
    rows = [row(7, { value_text: "CA Mehta" }), row(1, { value_text: "old" })];
    await save({ "1": null, "2": null });
    expect(m.deleteValue).toHaveBeenCalledTimes(1);
    expect(m.deleteValue).toHaveBeenCalledWith(CLIENT, 1, m.conn);
    expect(m.recordAudit).toHaveBeenCalledTimes(1);
    expect(m.recordAudit).toHaveBeenCalledWith(actor, expect.objectContaining({ details: 'field_id=1; field="Tax id"; operation=cleared' }), m.conn);
  });

  it("checkbox: absent row means false (R4)", async () => {
    // false with no row, null with no row: no-op
    await save({ "5": false });
    await save({ "5": null });
    expect(m.upsertValue).not.toHaveBeenCalled();
    expect(m.deleteValue).not.toHaveBeenCalled();
    expect(m.recordAudit).not.toHaveBeenCalled();
    // true with no row: created
    await save({ "5": true });
    expect(m.upsertValue).toHaveBeenLastCalledWith(CLIENT, 5, expect.objectContaining({ value_bool: true }), actor.id, m.conn);
    expect(m.recordAudit).toHaveBeenLastCalledWith(actor, expect.objectContaining({ details: 'field_id=5; field="Has GST"; operation=created' }), m.conn);
    // false over stored true: updated (row kept)
    vi.clearAllMocks();
    rows = [row(7, { value_text: "CA Mehta" }), row(5, { value_bool: 1 })];
    await save({ "5": false });
    expect(m.upsertValue).toHaveBeenCalledWith(CLIENT, 5, expect.objectContaining({ value_bool: false }), actor.id, m.conn);
    expect(m.deleteValue).not.toHaveBeenCalled();
    expect(m.recordAudit).toHaveBeenCalledWith(actor, expect.objectContaining({ details: 'field_id=5; field="Has GST"; operation=updated' }), m.conn);
    // false over stored false: no-op; null over stored false: cleared
    vi.clearAllMocks();
    rows = [row(7, { value_text: "CA Mehta" }), row(5, { value_bool: 0 })];
    await save({ "5": false });
    expect(m.upsertValue).not.toHaveBeenCalled();
    expect(m.recordAudit).not.toHaveBeenCalled();
    await save({ "5": null });
    expect(m.deleteValue).toHaveBeenCalledWith(CLIENT, 5, m.conn);
    expect(m.recordAudit).toHaveBeenCalledWith(actor, expect.objectContaining({ details: 'field_id=5; field="Has GST"; operation=cleared' }), m.conn);
  });

  it("save ignores unchanged archived option", async () => {
    rows = [row(7, { value_text: "CA Mehta" }), row(4, { value_option_id: 43 })];
    const out = await save({ "1": "hello" });
    expect(m.upsertValue).toHaveBeenCalledTimes(1);
    expect(m.upsertValue).toHaveBeenCalledWith(CLIENT, 1, expect.anything(), actor.id, m.conn);
    expect(m.deleteValue).not.toHaveBeenCalled();
    expect(out.fields.find((f) => f.definition.id === 4)?.value).toMatchObject({ value: 43, flags: ["archived_option"] });
  });

  it("re-sending an unchanged archived option or inactive staff member is a no-op, not an error", async () => {
    rows = [row(7, { value_text: "CA Mehta" }), row(4, { value_option_id: 43 }), row(6, { value_user_id: 102 })];
    await save({ "4": 43, "6": 102 });
    expect(m.upsertValue).not.toHaveBeenCalled();
    expect(m.recordAudit).not.toHaveBeenCalled();
  });

  it("audit details never contain values", async () => {
    const values = { "1": "PAN ABCDE1234F", "2": 987654, "3": "2027-03-31", "4": 42, "5": true, "6": 100 };
    const secrets = ["ABCDE1234F", "987654", "987,654", "2027-03-31", "31-03-2027", "Bronzeish", "Priya Sharma", "Ravi Kumar", "Platinum", "true"];
    rows = [row(7, { value_text: "CA Mehta" })];
    await save(values); // created
    rows = [
      row(7, { value_text: "CA Mehta" }),
      row(1, { value_text: "PAN ABCDE1234F" }),
      row(2, { value_number: 987654 }),
      row(3, { value_date: "2027-03-31" }),
      row(4, { value_option_id: 42 }),
      row(5, { value_bool: 1 }),
      row(6, { value_user_id: 100 }),
    ];
    await save({ "1": "PAN ABCDE1234F X", "2": 9876540, "3": "2027-03-30", "4": 41, "5": false, "6": 101 }); // updated
    await save({ "1": null, "2": null, "3": null, "4": null, "5": null, "6": null }); // cleared
    expect(m.recordAudit).toHaveBeenCalledTimes(18);
    const ops = new Set<string>();
    for (const [, entry] of m.recordAudit.mock.calls) {
      const serialized = JSON.stringify(entry);
      for (const s of secrets) expect(serialized).not.toContain(s);
      expect(entry.details).toMatch(/^field_id=\d+; field=".+"; operation=(created|updated|cleared)$/);
      ops.add(/operation=(\w+)/.exec(entry.details)![1]);
    }
    expect([...ops].sort()).toEqual(["cleared", "created", "updated"]);
  });

  it("an error message never contains the submitted value", async () => {
    const secret = "PAN ABCDE1234F SECRET-VALUE-XYZ";
    const bad = { "1": secret, "2": 987654.123, "3": "2027-02-30", "4": 999888, "6": 777666, "5": "yes-please" };
    const e = await failure(save(bad));
    expect(e.status).toBe(400);
    expect(Object.keys(e.details?.fieldErrors ?? {}).sort()).toEqual(["1", "2", "3", "4", "5", "6"]);
    const json = JSON.stringify({ message: e.message, details: e.details, string: String(e) });
    for (const s of ["ABCDE1234F", "SECRET-VALUE-XYZ", "987654", "2027-02-30", "999888", "777666", "yes-please"]) expect(json).not.toContain(s);
    expect(m.recordAudit).not.toHaveBeenCalled();
  });
});

describe("getClientValues", () => {
  it("returns active fields in order, archived fields only with a value, and counts missing required non-checkbox fields", async () => {
    const LEGACY2 = def(10, { label: "Legacy 2", archived: true });
    const REQ_CHECK = def(11, { label: "Required check", type: "checkbox", required: true });
    const REQ_ARCHIVED = def(12, { label: "Archived required", required: true, archived: true });
    const REQ_NUM = def(13, { label: "Required number", type: "number", required: true, settings: { decimals: 0 } });
    const active = [...ACTIVE, REQ_CHECK, REQ_NUM];
    m.listDefinitions.mockImplementation(async (_e: string, inc: boolean) => (inc ? [...active, LEGACY, LEGACY2, REQ_ARCHIVED] : active));
    rows = [row(8, { value_text: "kept" }), row(6, { value_user_id: 102 })];
    const out = await service.getClientValues(actor, CLIENT);
    expect(m.requireClientAccess).toHaveBeenCalledWith(actor, CLIENT);
    expect(out.fields.map((f) => f.definition.id)).toEqual(active.map((d) => d.id));
    expect(out.archived.map((f) => f.definition.id)).toEqual([8]);
    expect(out.archived[0].value).toMatchObject({ value: "kept", display: "kept" });
    expect(out.missing_required).toBe(2); // Referral (7) and Required number (13)
    expect(out.fields.find((f) => f.definition.id === 6)?.value).toMatchObject({ display: "Gone Person", flags: ["inactive_user"] });
    expect(out.fields.find((f) => f.definition.id === 5)?.value).toMatchObject({ value: false, display: "No" });
  });
});

describe("listStaffOptions", () => {
  it("returns active staff only, without the active flag", async () => {
    const out = await service.listStaffOptions();
    expect(out).toEqual([
      { id: 100, full_name: "Priya Sharma", role: "bookkeeper" },
      { id: 101, full_name: "Ravi Kumar", role: "cfo" },
    ]);
  });
});

describe("valuesBodySchema", () => {
  it("accepts 1 to 50 numeric-string keys", () => {
    expect(valuesBodySchema.safeParse({ values: { "12": "x", "15": null } }).success).toBe(true);
    expect(valuesBodySchema.safeParse({ values: {} }).success).toBe(false);
    expect(valuesBodySchema.safeParse({ values: { abc: 1 } }).success).toBe(false);
    expect(valuesBodySchema.safeParse({ values: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [String(i + 1), 1])) }).success).toBe(false);
    expect(valuesBodySchema.safeParse({ values: Object.fromEntries(Array.from({ length: 50 }, (_, i) => [String(i + 1), 1])) }).success).toBe(true);
  });

  it("rejects non-canonical ids (leading zeros, zero) so one field can't be sent twice", () => {
    expect(valuesBodySchema.safeParse({ values: { "1": "a", "01": "b" } }).success).toBe(false);
    expect(valuesBodySchema.safeParse({ values: { "0": "a" } }).success).toBe(false);
    expect(valuesBodySchema.safeParse({ values: { "10": "a" } }).success).toBe(true);
  });

  it("never echoes a value in its messages", () => {
    const r = valuesBodySchema.safeParse({ values: { "SECRET-KEY-ABC": "SECRET-VAL-XYZ" } });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).not.toContain("SECRET-VAL-XYZ");
  });
});
