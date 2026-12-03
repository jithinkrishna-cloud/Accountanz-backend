import { describe, expect, it, vi } from "vitest";

vi.mock("./audit.repository.js", () => ({ EXPORT_LIMIT: 2, auditLogsForExport: vi.fn(async () => [{}, {}, {}]) }));
vi.mock("./audit.service.js", () => ({ recordAudit: vi.fn() }));

const { exportAuditLogs, describeFilters } = await import("./audit.export.js");
const { auditListQuerySchema } = await import("./audit.validation.js");
const admin = { id: 1, email: "a@x.test", fullName: "A", role: "super_admin" as const };

describe("audit export", () => {
  it("refuses more rows than the limit and asks for a narrower range", async () => {
    await expect(exportAuditLogs(admin, {})).rejects.toMatchObject({ status: 400, message: expect.stringContaining("Narrow the date range") });
  });

  it("describes the filters in plain words", () => {
    expect(describeFilters({})).toBe("all dates");
    expect(describeFilters({ from: "2026-12-01" })).toBe("from 2026-12-01 to today");
    expect(describeFilters({ to: "2026-12-03" })).toBe("up to 2026-12-03");
    expect(describeFilters({ from: "2026-12-01", to: "2026-12-03", q: "invoice" })).toBe('from 2026-12-01 to 2026-12-03 · search "invoice"');
  });

  it("rejects a range that ends before it starts, and bad dates", () => {
    expect(auditListQuerySchema.safeParse({ from: "2026-12-03", to: "2026-12-01" }).success).toBe(false);
    expect(auditListQuerySchema.safeParse({ from: "03-12-2026" }).success).toBe(false);
    expect(auditListQuerySchema.safeParse({ from: "2026-12-01", to: "2026-12-01" }).success).toBe(true);
  });
});
