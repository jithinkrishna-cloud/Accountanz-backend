import { describe, expect, it, vi } from "vitest";
import type { AuthUser } from "../../types/auth.types.js";

const m = vi.hoisted(() => ({ myPlate: vi.fn() }));
vi.mock("./workspace.repository.js", () => ({ myPlate: m.myPlate }));
vi.mock("../access/client-access.js", () => ({
  clientScope: () => ({ sql: "{c} IN (1)", params: [] }),
  isClientReviewer: vi.fn(),
  requireClientAccess: vi.fn(),
}));
vi.mock("../closing/closing.service.js", () => ({ assessChecklist: vi.fn(), recentPeriods: () => ["2026-12"], setStatus: vi.fn() }));
vi.mock("../closing/closing.repository.js", () => ({ checklist: vi.fn(), currentStatus: vi.fn() }));
vi.mock("../../database/connection.js", () => ({ withTransaction: vi.fn() }));

const { myPlate } = await import("./workspace.service.js");
const me = { id: 7, role: "bookkeeper" } as unknown as AuthUser;
const row = (kind: "accounting" | "workspace", id: number, due_state: string, due_date: string | null, added_at = "2026-11-01") => ({ kind, id, due_state, due_date, added_at });

describe("everything on my plate", () => {
  it("reads only the signed-in person's work and lists it most urgent first, both systems together", async () => {
    m.myPlate.mockResolvedValue([
      row("workspace", 1, "none", null),
      row("accounting", 2, "upcoming", "2026-12-20"),
      row("workspace", 3, "today", "2026-12-04"),
      row("accounting", 4, "overdue", "2026-11-30"),
      row("accounting", 5, "upcoming", "2026-12-10"),
    ]);
    const rows = await myPlate(me);
    expect(m.myPlate).toHaveBeenCalledWith(7, expect.objectContaining({ sql: expect.any(String) }));
    expect(rows.map((r) => `${r.kind}:${r.id}`)).toEqual(["accounting:4", "workspace:3", "accounting:5", "accounting:2", "workspace:1"]);
  });
});
