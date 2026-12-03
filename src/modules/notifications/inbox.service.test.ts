import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ resolveRecipients: vi.fn(), insertNotifications: vi.fn() }));
vi.mock("./inbox.repository.js", () => m);
vi.mock("../settings/settings.repository.js", () => ({ getSettings: vi.fn() }));

const { notifyInApp, portalOf } = await import("./inbox.service.js");

describe("notifyInApp", () => {
  beforeEach(() => {
    m.resolveRecipients.mockReset();
    m.insertNotifications.mockReset().mockImplementation(async (rows: unknown[]) => rows.length);
  });

  it("splits ids from e-mails, drops blanks and duplicates, and passes the client for the company check", async () => {
    m.resolveRecipients.mockResolvedValue([]);
    await notifyInApp([3, 3, null, undefined, 0, "a@x.in", "a@x.in", "not-an-email"], { event: "e", category: "task", title: "t", clientId: 9 });
    expect(m.resolveRecipients).toHaveBeenCalledWith([3], ["a@x.in"], 9);
  });

  it("builds each recipient's link for their own portal and clips long text", async () => {
    m.resolveRecipients.mockResolvedValue([
      { id: 1, portal_role: "super_admin" },
      { id: 2, portal_role: "bookkeeper" },
      { id: 3, portal_role: "client_member" },
    ]);
    const n = await notifyInApp([1, 2, 3], { event: "x/1", category: "meeting", title: "T".repeat(300), body: "b", link: (p) => (p === "app" ? null : `/${p}/meetings/5`) });
    expect(n).toBe(3);
    const rows = m.insertNotifications.mock.calls[0]![0] as { userId: number; link: string | null; title: string; eventKey: string }[];
    expect(rows.map((r) => [r.userId, r.link])).toEqual([
      [1, "/admin/meetings/5"],
      [2, "/team/meetings/5"],
      [3, null],
    ]);
    expect(rows[0]!.title).toHaveLength(200);
    expect(rows.every((r) => r.eventKey === "x/1")).toBe(true);
  });

  it("never throws, so the email and the action that caused it carry on", async () => {
    m.resolveRecipients.mockRejectedValue(new Error("db down"));
    await expect(notifyInApp([1], { event: "e", category: "task", title: "t" })).resolves.toBe(0);
  });
});

describe("portalOf", () => {
  it("maps roles to portals", () => {
    expect([portalOf("ops_admin"), portalOf("reviewer"), portalOf("client_owner")]).toEqual(["admin", "team", "app"]);
  });
});

describe("date formatting", () => {
  it("shows dates and periods the way the portals do", async () => {
    const { dmy, monthLabel } = await import("./inbox.service.js");
    expect(dmy("2026-12-06")).toBe("06-12-2026");
    expect(dmy("2026-12-06 10:30:00")).toBe("06-12-2026");
    expect(dmy(null)).toBe("");
    expect(monthLabel("2026-11")).toBe("November 2026");
    expect(monthLabel("FY2026-27")).toBe("FY2026-27");
  });
});
