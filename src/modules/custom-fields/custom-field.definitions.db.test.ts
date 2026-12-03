import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pool } from "../../database/connection.js";
import type { AuthUser } from "../../types/auth.types.js";

// The service opens its own transactions, so these tests commit. Everything they create is removed by id in afterAll.
describe.skipIf(process.env.RUN_DB_TESTS !== "1")("custom field definitions (real DB)", () => {
  const created: number[] = [];
  let actor: AuthUser;
  let service: typeof import("./custom-field.service.js");
  const tag = `ZZCF${Date.now() % 100000}`;

  beforeAll(async () => {
    service = await import("./custom-field.service.js");
    const [rows] = await pool.query<any[]>("SELECT id, email, portal_role FROM users WHERE portal_role = 'super_admin' ORDER BY id LIMIT 1");
    expect(rows.length).toBe(1);
    actor = { id: rows[0].id, email: rows[0].email, role: rows[0].portal_role } as unknown as AuthUser;
  });

  afterAll(async () => {
    if (created.length) {
      await pool.query("DELETE FROM custom_field_options WHERE field_id IN (?)", [created]);
      await pool.query("DELETE FROM audit_logs WHERE entity_type = 'CustomField' AND entity_id IN (?)", [created.map(String)]);
      await pool.query("DELETE FROM custom_field_definitions WHERE id IN (?)", [created]);
    }
    await pool.query("DELETE FROM audit_logs WHERE action = 'Custom fields reordered' AND details LIKE ?", [`%${tag}%`]);
    await pool.end();
  });

  async function make(label: string, extra: Record<string, unknown> = {}) {
    const def = await service.createDefinition(actor, { entity: "client", label, type: "text", help_text: null, required: false, ...extra } as never);
    created.push(def.id);
    return def;
  }

  it("runs the full lifecycle: create, patch options, archive, restore, reorder", async () => {
    const tier = await make(`${tag} Tier`, { type: "dropdown", options: [{ label: "Gold" }, { label: "Silver" }] });
    const note = await make(`${tag} Note`);
    expect(tier.key).toMatch(/^zzcf\d+_tier$/);
    expect(note.position).toBe(tier.position + 1);
    expect(tier.options.map((o) => o.label)).toEqual(["Gold", "Silver"]);

    const [gold, silver] = tier.options;
    const patched = await service.updateDefinition(actor, tier.id, {
      options: [{ id: gold.id, label: "Platinum" }, { id: silver.id, label: "Silver", archived: true }, { label: "Bronze" }],
    });
    expect(patched.options.map((o) => [o.label, o.archived])).toEqual([
      ["Platinum", false],
      ["Silver", true],
      ["Bronze", false],
    ]);
    expect(patched.options[0].id).toBe(gold.id);

    const [audits] = await pool.query<any[]>("SELECT details FROM audit_logs WHERE entity_type = 'CustomField' AND entity_id = ? AND action = 'Custom field updated'", [String(tier.id)]);
    expect(audits).toHaveLength(1);
    expect(audits[0].details).toContain('option renamed "Gold" → "Platinum"');

    const archived = await service.archiveDefinition(actor, tier.id);
    expect(archived.archived).toBe(true);
    const [optRows] = await pool.query<any[]>("SELECT id FROM custom_field_options WHERE field_id = ?", [tier.id]);
    expect(optRows).toHaveLength(3);
    expect((await service.listDefinitions("client", false)).some((d) => d.id === tier.id)).toBe(false);
    const withArchived = await service.listDefinitions("client", true);
    expect(withArchived.find((d) => d.id === tier.id)?.options).toHaveLength(3);
    await service.archiveDefinition(actor, tier.id); // idempotent
    const [archiveAudits] = await pool.query<any[]>("SELECT id FROM audit_logs WHERE entity_type = 'CustomField' AND entity_id = ? AND action = 'Custom field archived'", [String(tier.id)]);
    expect(archiveAudits).toHaveLength(1);

    const restored = await service.restoreDefinition(actor, tier.id);
    expect(restored.archived).toBe(false);
    expect(restored.position).toBeGreaterThan(note.position);

    // Swap only our two fields; every other active field keeps its place.
    const active = await service.listDefinitions("client", false);
    const others = active.filter((d) => d.id !== tier.id && d.id !== note.id).map((d) => d.id);
    const reordered = await service.reorderDefinitions(actor, "client", [...others, tier.id, note.id]);
    const tail = reordered.slice(-2).map((d) => d.id);
    expect(tail).toEqual([tier.id, note.id]);
    await expect(service.reorderDefinitions(actor, "client", [tier.id])).rejects.toMatchObject({ message: "Send every active field exactly once" });
  });

  it("treats a name differing only by case as a duplicate (409)", async () => {
    await make(`${tag} Risk Rating`);
    await expect(
      service.createDefinition(actor, { entity: "client", label: `${tag} risk rating`, type: "text", help_text: null, required: false } as never),
    ).rejects.toMatchObject({ status: 409, details: { fieldErrors: { label: ["A field with this name already exists"] } } });
  });

  it("treats accent differences as a duplicate (409) via the unique index", async () => {
    await make(`${tag} Resume`);
    await expect(
      service.createDefinition(actor, { entity: "client", label: `${tag} Résumé`, type: "text", help_text: null, required: false } as never),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("rolls the whole create back when a later step fails", async () => {
    await expect(
      service.createDefinition(actor, { entity: "client", label: `${tag} Bad`, type: "dropdown", help_text: null, required: false, options: [{ label: "A" }, { label: "a" }] } as never),
    ).rejects.toMatchObject({ status: 400 });
    const [rows] = await pool.query<any[]>("SELECT id FROM custom_field_definitions WHERE label = ?", [`${tag} Bad`]);
    expect(rows).toHaveLength(0);
  });

  it("refuses removing an option and enforces it against the real rows", async () => {
    const d = await make(`${tag} Pick`, { type: "dropdown", options: [{ label: "One" }, { label: "Two" }] });
    await expect(service.updateDefinition(actor, d.id, { options: [{ id: d.options[0].id, label: "One" }] })).rejects.toMatchObject({
      details: { fieldErrors: { options: ["Options can't be removed. Archive them instead."] } },
    });
  });
});
