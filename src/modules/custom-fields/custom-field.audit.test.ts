import { describe, expect, it } from "vitest";
import {
  definitionAuditEntry,
  definitionChangeSummary,
  reorderAuditEntry,
  valueAuditEntry,
  valueOperation,
} from "./custom-field.audit.js";
import type { CustomFieldDefinition } from "./custom-field.types.js";

function def(over: Partial<CustomFieldDefinition> = {}): CustomFieldDefinition {
  return {
    id: 12,
    key: "risk",
    label: "Risk",
    type: "dropdown",
    help_text: null,
    required: false,
    settings: {},
    options: [
      { id: 1, label: "Low", position: 0, archived: false },
      { id: 2, label: "Med", position: 1, archived: false },
    ],
    position: 0,
    archived: false,
    archived_at: null,
    updated_at: "2026-12-03 00:00:00",
    ...over,
  };
}

describe("valueOperation", () => {
  it("follows the truth table", () => {
    expect(valueOperation(null, "a")).toBe("created");
    expect(valueOperation("a", "b")).toBe("updated");
    expect(valueOperation("a", null)).toBe("cleared");
    expect(valueOperation("a", "a")).toBeNull();
    expect(valueOperation(false, false)).toBeNull();
    expect(valueOperation(1, 1.0)).toBeNull();
    expect(valueOperation(null, null)).toBeNull();
    expect(valueOperation(false, true)).toBe("updated");
  });
});

describe("audit entries", () => {
  it("value audit entry has no value content", () => {
    const e = valueAuditEntry(5, { id: 12, label: "Risk rating" }, "updated");
    expect(e).toEqual({
      action: "Client custom field changed",
      entityType: "Client",
      entityId: 5,
      clientId: 5,
      details: 'field_id=12; field="Risk rating"; operation=updated',
    });
  });

  it("definition entries", () => {
    const d = def({ label: "Risk rating", required: true });
    expect(definitionAuditEntry("created", d)).toEqual({
      action: "Custom field created",
      entityType: "CustomField",
      entityId: 12,
      details: "Risk rating (dropdown, required)",
    });
    expect(definitionAuditEntry("created", def()).details).toBe("Risk (dropdown, optional)");
    expect(definitionAuditEntry("updated", d, "required off → on").details).toBe("required off → on");
    expect(definitionAuditEntry("archived", d).details).toBe("Risk rating");
    expect(definitionAuditEntry("restored", d).action).toBe("Custom field restored");
    expect(definitionAuditEntry("archived", d)).not.toHaveProperty("clientId");
  });

  it("reorder entry", () => {
    expect(reorderAuditEntry(["A", "B"])).toEqual({
      action: "Custom fields reordered",
      entityType: "CustomField",
      entityId: null,
      details: "A, B",
    });
  });
});

describe("definitionChangeSummary", () => {
  it("returns empty string when nothing changed", () => {
    expect(definitionChangeSummary(def(), def())).toBe("");
    expect(definitionChangeSummary(def({ settings: { min: 1, max: 2 } }), def({ settings: { max: 2, min: 1 } }))).toBe("");
  });

  it("covers scalar fragments", () => {
    expect(definitionChangeSummary(def(), def({ label: "Risk rating" }))).toBe('label "Risk" → "Risk rating"');
    expect(definitionChangeSummary(def(), def({ required: true }))).toBe("required off → on");
    expect(definitionChangeSummary(def({ required: true }), def())).toBe("required on → off");
    expect(definitionChangeSummary(def(), def({ help_text: "hi" }))).toBe("help text changed");
    expect(definitionChangeSummary(def(), def({ settings: { max: 5 } }))).toBe("settings changed");
  });

  it("covers option fragments", () => {
    const base = def();
    const added = def({ options: [...base.options, { id: 3, label: "Very high", position: 2, archived: false }] });
    expect(definitionChangeSummary(base, added)).toBe('option added "Very high"');
    const renamed = def({ options: [base.options[0], { ...base.options[1], label: "Medium" }] });
    expect(definitionChangeSummary(base, renamed)).toBe('option renamed "Med" → "Medium"');
    const archived = def({ options: [{ ...base.options[0], archived: true }, base.options[1]] });
    expect(definitionChangeSummary(base, archived)).toBe('option archived "Low"');
    expect(definitionChangeSummary(archived, base)).toBe('option restored "Low"');
    const reordered = def({
      options: [
        { ...base.options[1], position: 0 },
        { ...base.options[0], position: 1 },
      ],
    });
    expect(definitionChangeSummary(base, reordered)).toBe("options reordered");
  });

  it("joins fragments in order", () => {
    const base = def();
    const after = def({
      label: "Risk rating",
      required: true,
      help_text: "x",
      settings: { max: 1 },
      options: [
        base.options[0],
        { ...base.options[1], label: "Medium" },
        { id: 3, label: "Very high", position: 2, archived: false },
      ],
    });
    expect(definitionChangeSummary(base, after)).toBe(
      'label "Risk" → "Risk rating"; required off → on; help text changed; settings changed; option added "Very high"; option renamed "Med" → "Medium"',
    );
  });
});
