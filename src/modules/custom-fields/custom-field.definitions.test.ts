import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthUser } from "../../types/auth.types.js";
import type { CustomFieldDefinition } from "./custom-field.types.js";

const m = vi.hoisted(() => ({
  conn: { tag: "tx" },
  listDefinitions: vi.fn(),
  findDefinition: vi.fn(),
  lockEntity: vi.fn(),
  entityOf: vi.fn(),
  takenKeys: vi.fn(),
  insertDefinition: vi.fn(),
  updateDefinition: vi.fn(),
  setArchived: vi.fn(),
  upsertOptions: vi.fn(),
  setPositions: vi.fn(),
  recordAudit: vi.fn(),
}));

vi.mock("../../database/connection.js", () => ({ withTransaction: (fn: (c: unknown) => unknown) => fn(m.conn) }));
vi.mock("../audit/audit.service.js", () => ({ recordAudit: m.recordAudit }));
vi.mock("./custom-field.repository.js", () => ({
  listDefinitions: m.listDefinitions,
  findDefinition: m.findDefinition,
  lockEntity: m.lockEntity,
  entityOf: m.entityOf,
  takenKeys: m.takenKeys,
  insertDefinition: m.insertDefinition,
  updateDefinition: m.updateDefinition,
  setArchived: m.setArchived,
  upsertOptions: m.upsertOptions,
  setPositions: m.setPositions,
}));

const service = await import("./custom-field.service.js");
const { definitionPatchSchema, definitionCreateSchema, reorderSchema, definitionListQuerySchema } = await import("./custom-field.validation.js");

const admin = { id: 1, role: "super_admin" } as unknown as AuthUser;

function def(over: Partial<CustomFieldDefinition> = {}): CustomFieldDefinition {
  return {
    id: 10,
    key: "risk_rating",
    label: "Risk Rating",
    type: "text",
    help_text: null,
    required: false,
    settings: { max_length: 255 },
    options: [],
    position: 1,
    archived: false,
    archived_at: null,
    updated_at: "2026-12-03 10:00:00",
    ...over,
  };
}

const dropdown = (): CustomFieldDefinition =>
  def({
    id: 11,
    key: "tier",
    label: "Tier",
    type: "dropdown",
    settings: {},
    options: [
      { id: 1, label: "Gold", position: 1, archived: false },
      { id: 2, label: "Silver", position: 2, archived: false },
    ],
  });

const locked = (n: number, archived = 0) => [
  ...Array.from({ length: n }, (_, i) => ({ id: i + 1, position: i + 1, archived: false })),
  ...Array.from({ length: archived }, (_, i) => ({ id: 1000 + i, position: 99, archived: true })),
];

async function failure(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    return e as { code: string; status: number; message: string; details?: { fieldErrors?: Record<string, string[]> } };
  }
  throw new Error("expected rejection");
}

beforeEach(() => {
  vi.resetAllMocks();
  m.lockEntity.mockResolvedValue(locked(3));
  m.entityOf.mockResolvedValue("client");
  m.takenKeys.mockResolvedValue(new Set<string>());
  m.insertDefinition.mockResolvedValue(10);
  m.findDefinition.mockResolvedValue(def());
});

describe("createDefinition", () => {
  const input = { entity: "client", label: "Risk Rating", type: "text", help_text: null, required: false } as const;

  it("creates with a generated key, last position and normalised settings", async () => {
    const out = await service.createDefinition(admin, input);
    expect(m.insertDefinition).toHaveBeenCalledWith(
      expect.objectContaining({ entity: "client", key: "risk_rating", label: "Risk Rating", type: "text", position: 4, settings: { max_length: 255 }, createdBy: 1 }),
      m.conn,
    );
    expect(out.id).toBe(10);
  });

  it("locks the entity first and counts only active fields; archived ones do not count towards the limit or position", async () => {
    m.lockEntity.mockResolvedValue(locked(49, 5));
    await service.createDefinition(admin, input);
    expect(m.lockEntity).toHaveBeenCalledWith("client", m.conn);
    expect(m.lockEntity.mock.invocationCallOrder[0]).toBeLessThan(m.takenKeys.mock.invocationCallOrder[0]);
    expect(m.insertDefinition).toHaveBeenCalledWith(expect.objectContaining({ position: 50 }), m.conn);
  });

  it("maps a duplicate generated key from the database to the same 409 label error", async () => {
    m.insertDefinition.mockRejectedValue(Object.assign(new Error("Duplicate entry for key 'custom_field_definitions.uq_cfd_key'"), { code: "ER_DUP_ENTRY" }));
    const e = await failure(service.createDefinition(admin, input));
    expect(e.status).toBe(409);
    expect(e.details).toEqual({ fieldErrors: { label: ["A field with this name already exists"] } });
  });

  it("derives a unique key when the first one is taken", async () => {
    m.takenKeys.mockResolvedValue(new Set(["risk_rating"]));
    await service.createDefinition(admin, input);
    expect(m.insertDefinition).toHaveBeenCalledWith(expect.objectContaining({ key: "risk_rating_2" }), m.conn);
  });

  it("refuses a 51st active field", async () => {
    m.lockEntity.mockResolvedValue(locked(50));
    const e = await failure(service.createDefinition(admin, input));
    expect(e.code).toBe("VALIDATION_ERROR");
    expect(e.status).toBe(400);
    expect(e.message).toBe("You can have up to 50 active custom fields");
    expect(m.insertDefinition).not.toHaveBeenCalled();
  });

  it("writes dropdown options in order", async () => {
    m.findDefinition.mockResolvedValue(dropdown());
    await service.createDefinition(admin, { entity: "client", label: "Tier", type: "dropdown", help_text: null, required: false, options: [{ label: "Gold" }, { label: "Silver" }] });
    expect(m.upsertOptions).toHaveBeenCalledWith(
      10,
      [
        { label: "Gold", archived: false, position: 1 },
        { label: "Silver", archived: false, position: 2 },
      ],
      m.conn,
    );
  });

  it("rejects options whose names collide ignoring case", async () => {
    const e = await failure(
      service.createDefinition(admin, { entity: "client", label: "Tier", type: "dropdown", help_text: null, required: false, options: [{ label: "Gold" }, { label: " gold" }] }),
    );
    expect(e.code).toBe("VALIDATION_ERROR");
    expect(e.details?.fieldErrors?.options).toEqual(["Option names must be different"]);
  });

  it("maps a duplicate name from the database to a 409 field error", async () => {
    m.insertDefinition.mockRejectedValue(Object.assign(new Error("Duplicate entry 'client-resume' for key 'custom_field_definitions.uq_cfd_label'"), { code: "ER_DUP_ENTRY" }));
    const e = await failure(service.createDefinition(admin, input));
    expect(e.code).toBe("CONFLICT");
    expect(e.status).toBe(409);
    expect(e.details).toEqual({ fieldErrors: { label: ["A field with this name already exists"] } });
  });

  it("rethrows other database errors untouched", async () => {
    const boom = Object.assign(new Error("deadlock"), { code: "ER_LOCK_DEADLOCK" });
    m.insertDefinition.mockRejectedValue(boom);
    await expect(service.createDefinition(admin, input)).rejects.toBe(boom);
  });

  it("writes the audit row on the transaction connection", async () => {
    await service.createDefinition(admin, input);
    expect(m.recordAudit).toHaveBeenCalledTimes(1);
    expect(m.recordAudit.mock.calls[0][0]).toBe(admin);
    expect(m.recordAudit.mock.calls[0][1]).toMatchObject({ action: "Custom field created", entityId: 10 });
    expect(m.recordAudit.mock.calls[0][2]).toBe(m.conn);
  });
});

describe("updateDefinition", () => {
  it("locks the row, applies the changes and audits the summary on the transaction", async () => {
    m.findDefinition.mockResolvedValueOnce(def()).mockResolvedValueOnce(def({ label: "Risk Level" }));
    await service.updateDefinition(admin, 10, { label: "Risk Level" });
    expect(m.findDefinition).toHaveBeenNthCalledWith(1, 10, m.conn, true);
    expect(m.updateDefinition).toHaveBeenCalledWith(10, { label: "Risk Level", helpText: null, required: false, settings: { max_length: 255 } }, m.conn);
    expect(m.recordAudit).toHaveBeenCalledWith(admin, expect.objectContaining({ action: "Custom field updated", details: 'label "Risk Rating" → "Risk Level"' }), m.conn);
  });

  it("skips the audit row when nothing changed", async () => {
    await service.updateDefinition(admin, 10, { label: "Risk Rating" });
    expect(m.recordAudit).not.toHaveBeenCalled();
  });

  it("returns 404 for an unknown field", async () => {
    m.findDefinition.mockResolvedValue(null);
    const e = await failure(service.updateDefinition(admin, 99, { label: "Whatever" }));
    expect(e.code).toBe("NOT_FOUND");
  });

  it("refuses required on a checkbox", async () => {
    m.findDefinition.mockResolvedValue(def({ type: "checkbox", settings: {} }));
    const e = await failure(service.updateDefinition(admin, 10, { required: true }));
    expect(e.code).toBe("VALIDATION_ERROR");
    expect(e.details?.fieldErrors?.required).toBeDefined();
    expect(m.updateDefinition).not.toHaveBeenCalled();
  });

  it("checks settings against the field's own type", async () => {
    const e = await failure(service.updateDefinition(admin, 10, { settings: { decimals: 2 } }));
    expect(e.code).toBe("VALIDATION_ERROR");
    expect(e.details?.fieldErrors?.settings).toBeDefined();
  });

  it("stores normalised settings", async () => {
    m.findDefinition.mockResolvedValue(def({ type: "number", settings: { decimals: 2, min: null, max: null } }));
    await service.updateDefinition(admin, 10, { settings: { decimals: 0, min: 1, max: 5 } });
    expect(m.updateDefinition).toHaveBeenCalledWith(10, expect.objectContaining({ settings: { decimals: 0, min: 1, max: 5 } }), m.conn);
  });

  it("refuses options on a field that is not a dropdown", async () => {
    const e = await failure(service.updateDefinition(admin, 10, { options: [{ label: "A" }] }));
    expect(e.code).toBe("VALIDATION_ERROR");
    expect(e.details?.fieldErrors?.options).toBeDefined();
  });

  describe("options", () => {
    beforeEach(() => m.findDefinition.mockResolvedValue(dropdown()));

    it("renames, adds and archives options, positions follow the sent order", async () => {
      await service.updateDefinition(admin, 11, {
        options: [{ id: 1, label: "Platinum" }, { id: 2, label: "Silver", archived: true }, { label: "Bronze" }],
      });
      expect(m.upsertOptions).toHaveBeenCalledWith(
        11,
        [
          { id: 1, label: "Platinum", archived: false, position: 1 },
          { id: 2, label: "Silver", archived: true, position: 2 },
          { label: "Bronze", archived: false, position: 3 },
        ],
        m.conn,
      );
    });

    it("lets two options swap labels and passes the write plan to the repository", async () => {
      await service.updateDefinition(admin, 11, { options: [{ id: 1, label: "Silver" }, { id: 2, label: "Gold" }] });
      expect(m.upsertOptions).toHaveBeenCalledWith(11, [{ id: 1, label: "Silver", archived: false, position: 1 }, { id: 2, label: "Gold", archived: false, position: 2 }], m.conn);
    });

    it("lets a new option reuse the label of one being renamed", async () => {
      await service.updateDefinition(admin, 11, { options: [{ label: "Gold" }, { id: 1, label: "Platinum" }, { id: 2, label: "Silver" }] });
      expect(m.upsertOptions).toHaveBeenCalled();
    });

    it("keeps an option's archived state when the patch leaves archived out", async () => {
      m.findDefinition.mockResolvedValue({ ...dropdown(), options: [{ id: 1, label: "Gold", position: 1, archived: false }, { id: 2, label: "Silver", position: 2, archived: true }] });
      await service.updateDefinition(admin, 11, { options: [{ id: 1, label: "Gold" }, { id: 2, label: "Silver" }, { label: "New" }] });
      expect(m.upsertOptions).toHaveBeenCalledWith(
        11,
        [
          { id: 1, label: "Gold", archived: false, position: 1 },
          { id: 2, label: "Silver", archived: true, position: 2 },
          { label: "New", archived: false, position: 3 },
        ],
        m.conn,
      );
    });

    it("refuses to drop an existing option", async () => {
      const e = await failure(service.updateDefinition(admin, 11, { options: [{ id: 1, label: "Gold" }] }));
      expect(e.code).toBe("VALIDATION_ERROR");
      expect(e.details?.fieldErrors?.options).toEqual(["Options can't be removed. Archive them instead."]);
      expect(m.upsertOptions).not.toHaveBeenCalled();
    });

    it("refuses an option id that belongs to another field", async () => {
      const e = await failure(service.updateDefinition(admin, 11, { options: [{ id: 1, label: "Gold" }, { id: 2, label: "Silver" }, { id: 77, label: "Other" }] }));
      expect(e.code).toBe("VALIDATION_ERROR");
      expect(e.details?.fieldErrors?.options).toEqual(["Unknown option"]);
    });

    it("refuses archiving every option", async () => {
      const e = await failure(service.updateDefinition(admin, 11, { options: [{ id: 1, label: "Gold", archived: true }, { id: 2, label: "Silver", archived: true }] }));
      expect(e.code).toBe("VALIDATION_ERROR");
      expect(e.details?.fieldErrors?.options).toEqual(["Keep at least one active option"]);
    });

    it("refuses more than 100 options", async () => {
      const extra = Array.from({ length: 99 }, (_, i) => ({ label: `Extra ${i}` }));
      const e = await failure(service.updateDefinition(admin, 11, { options: [{ id: 1, label: "Gold" }, { id: 2, label: "Silver" }, ...extra] }));
      expect(e.code).toBe("VALIDATION_ERROR");
      expect(e.details?.fieldErrors?.options).toEqual(["Up to 100 options"]);
    });

    it("refuses option names that collide ignoring case", async () => {
      const e = await failure(service.updateDefinition(admin, 11, { options: [{ id: 1, label: "silver" }, { id: 2, label: "Silver" }] }));
      expect(e.code).toBe("VALIDATION_ERROR");
      expect(e.details?.fieldErrors?.options).toEqual(["Option names must be different"]);
    });

    it("maps a duplicate option name from the database to a field error", async () => {
      m.upsertOptions.mockRejectedValue(Object.assign(new Error("Duplicate entry for key 'custom_field_options.uq_cfo_label'"), { code: "ER_DUP_ENTRY" }));
      const e = await failure(service.updateDefinition(admin, 11, { options: [{ id: 1, label: "Gold" }, { id: 2, label: "Silver" }] }));
      expect(e.details?.fieldErrors?.options).toEqual(["Option names must be different"]);
    });
  });

  it("maps a duplicate name from the database to a 409 field error", async () => {
    m.updateDefinition.mockRejectedValue(Object.assign(new Error("Duplicate entry for key 'custom_field_definitions.uq_cfd_label'"), { code: "ER_DUP_ENTRY" }));
    const e = await failure(service.updateDefinition(admin, 10, { label: "Taken" }));
    expect(e.code).toBe("CONFLICT");
    expect(e.details).toEqual({ fieldErrors: { label: ["A field with this name already exists"] } });
  });
});

describe("archiveDefinition / restoreDefinition", () => {
  it("archives under a row lock and audits on the transaction", async () => {
    m.findDefinition.mockResolvedValueOnce(def()).mockResolvedValueOnce(def({ archived: true, archived_at: "2026-12-03 11:00:00" }));
    const out = await service.archiveDefinition(admin, 10);
    expect(m.findDefinition).toHaveBeenNthCalledWith(1, 10, m.conn, true);
    expect(m.setArchived).toHaveBeenCalledWith(10, true, null, m.conn);
    expect(m.recordAudit).toHaveBeenCalledWith(admin, expect.objectContaining({ action: "Custom field archived" }), m.conn);
    expect(out.archived).toBe(true);
  });

  it("is idempotent: an archived field is returned with no write and no audit", async () => {
    const archived = def({ archived: true, archived_at: "2026-12-03 11:00:00" });
    m.findDefinition.mockResolvedValue(archived);
    await expect(service.archiveDefinition(admin, 10)).resolves.toBe(archived);
    expect(m.setArchived).not.toHaveBeenCalled();
    expect(m.recordAudit).not.toHaveBeenCalled();
  });

  it("restores to the last position", async () => {
    m.findDefinition.mockResolvedValueOnce(def({ archived: true, archived_at: "x" })).mockResolvedValueOnce(def({ position: 4 }));
    await service.restoreDefinition(admin, 10);
    expect(m.lockEntity.mock.invocationCallOrder[0]).toBeLessThan(m.findDefinition.mock.invocationCallOrder[0]);
    expect(m.setArchived).toHaveBeenCalledWith(10, false, 4, m.conn);
    expect(m.recordAudit).toHaveBeenCalledWith(admin, expect.objectContaining({ action: "Custom field restored" }), m.conn);
  });

  it("refuses to restore when 50 fields are active", async () => {
    m.findDefinition.mockResolvedValue(def({ archived: true, archived_at: "x" }));
    m.lockEntity.mockResolvedValue(locked(50, 1));
    const e = await failure(service.restoreDefinition(admin, 10));
    expect(e.code).toBe("VALIDATION_ERROR");
    expect(e.message).toBe("You can have up to 50 active custom fields");
    expect(m.setArchived).not.toHaveBeenCalled();
  });

  it("restoring an active field changes nothing", async () => {
    const active = def();
    m.findDefinition.mockResolvedValue(active);
    await expect(service.restoreDefinition(admin, 10)).resolves.toBe(active);
    expect(m.setArchived).not.toHaveBeenCalled();
    expect(m.recordAudit).not.toHaveBeenCalled();
  });

  it("returns 404 for an unknown field", async () => {
    m.findDefinition.mockResolvedValue(null);
    m.entityOf.mockResolvedValue(null);
    expect((await failure(service.archiveDefinition(admin, 5))).code).toBe("NOT_FOUND");
    expect((await failure(service.restoreDefinition(admin, 5))).code).toBe("NOT_FOUND");
  });
});

describe("reorderDefinitions", () => {
  const active = [def({ id: 1, label: "A" }), def({ id: 2, label: "B" }), def({ id: 3, label: "C" })];

  it("sets positions in the sent order and audits the new order", async () => {
    m.listDefinitions.mockResolvedValue(active);
    m.lockEntity.mockResolvedValue([...locked(3), ...locked(0, 2)]);
    await service.reorderDefinitions(admin, "client", [3, 1, 2]);
    expect(m.lockEntity.mock.invocationCallOrder[0]).toBeLessThan(m.listDefinitions.mock.invocationCallOrder[0]);
    expect(m.listDefinitions).toHaveBeenCalledWith("client", false, m.conn);
    expect(m.setPositions).toHaveBeenCalledWith([3, 1, 2], m.conn);
    expect(m.recordAudit).toHaveBeenCalledWith(admin, expect.objectContaining({ action: "Custom fields reordered", details: "C, A, B" }), m.conn);
  });

  it.each([[[1, 2]], [[1, 2, 3, 4]], [[1, 2, 9]]])("refuses %j unless it matches the active fields exactly", async (ids) => {
    m.listDefinitions.mockResolvedValue(active);
    m.lockEntity.mockResolvedValue(locked(3));
    const e = await failure(service.reorderDefinitions(admin, "client", ids));
    expect(e.code).toBe("VALIDATION_ERROR");
    expect(e.message).toBe("Send every active field exactly once");
    expect(m.setPositions).not.toHaveBeenCalled();
  });
});

describe("listDefinitions", () => {
  it("passes through to the repository", async () => {
    m.listDefinitions.mockResolvedValue([def()]);
    await expect(service.listDefinitions("client", true)).resolves.toHaveLength(1);
    expect(m.listDefinitions).toHaveBeenCalledWith("client", true);
  });
});

describe("validation schemas", () => {
  it("create: defaults required to false, requires options for dropdown, forbids them otherwise", () => {
    expect(definitionCreateSchema.parse({ entity: "client", label: "Notes", type: "text" }).required).toBe(false);
    expect(definitionCreateSchema.safeParse({ entity: "client", label: "Tier", type: "dropdown" }).success).toBe(false);
    expect(definitionCreateSchema.safeParse({ entity: "client", label: "Tier", type: "dropdown", options: [] }).success).toBe(false);
    expect(definitionCreateSchema.safeParse({ entity: "client", label: "Tier", type: "dropdown", options: [{ label: "A" }] }).success).toBe(true);
    expect(definitionCreateSchema.safeParse({ entity: "client", label: "Notes", type: "text", options: [{ label: "A" }] }).success).toBe(false);
  });

  it("create: a checkbox cannot be required; settings are checked for the type", () => {
    expect(definitionCreateSchema.safeParse({ entity: "client", label: "Active", type: "checkbox", required: true }).success).toBe(false);
    expect(definitionCreateSchema.safeParse({ entity: "client", label: "Notes", type: "text", settings: { decimals: 2 } }).success).toBe(false);
    expect(definitionCreateSchema.safeParse({ entity: "client", label: "Notes", type: "text", settings: { max_length: 100 } }).success).toBe(true);
  });

  it("create: more than 100 options fails", () => {
    const options = Array.from({ length: 101 }, (_, i) => ({ label: `o${i}` }));
    expect(definitionCreateSchema.safeParse({ entity: "client", label: "Tier", type: "dropdown", options }).success).toBe(false);
  });

  it("patch: type, key and entity are rejected", () => {
    for (const bad of [{ type: "text" }, { key: "x" }, { entity: "client" }]) {
      expect(definitionPatchSchema.safeParse(bad).success).toBe(false);
    }
    expect(definitionPatchSchema.safeParse({ label: "Ok name" }).success).toBe(true);
  });

  it("reorder: 1-50 unique ids", () => {
    expect(reorderSchema.safeParse({ entity: "client", ids: [1, 1] }).success).toBe(false);
    expect(reorderSchema.safeParse({ entity: "client", ids: [] }).success).toBe(false);
    expect(reorderSchema.safeParse({ entity: "client", ids: Array.from({ length: 51 }, (_, i) => i + 1) }).success).toBe(false);
    expect(reorderSchema.safeParse({ entity: "client", ids: [2, 1] }).success).toBe(true);
  });

  it("list query: defaults to client, no archived; parses include_archived", () => {
    expect(definitionListQuerySchema.parse({})).toEqual({ entity: "client", include_archived: false });
    expect(definitionListQuerySchema.parse({ include_archived: "true" }).include_archived).toBe(true);
    expect(definitionListQuerySchema.safeParse({ include_archived: "yes" }).success).toBe(false);
  });
});
