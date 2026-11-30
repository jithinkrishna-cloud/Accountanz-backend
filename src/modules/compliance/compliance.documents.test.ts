import { describe, expect, it } from "vitest";
import { defaultRequestDue } from "./compliance.documents.js";

describe("defaultRequestDue (documents asked for a filing)", () => {
  it("is 5 days before the filing", () => {
    expect(defaultRequestDue("2026-12-20", "2026-11-30")).toBe("2026-12-15");
  });

  it("asks for tomorrow when 5 days before has already passed", () => {
    expect(defaultRequestDue("2026-12-03", "2026-11-30")).toBe("2026-12-01");
  });

  it("asks for tomorrow when the filing is already overdue", () => {
    expect(defaultRequestDue("2026-11-20", "2026-11-30")).toBe("2026-12-01");
  });

  it("asks for today when the filing itself is due today", () => {
    expect(defaultRequestDue("2026-11-30", "2026-11-30")).toBe("2026-11-30");
  });
});
