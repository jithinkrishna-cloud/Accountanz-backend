import { describe, expect, it } from "vitest";
import { buildWeek, mondayOf, weekDays } from "./timesheet.service.js";
import type { TimeEntryRow } from "./timesheet.repository.js";

describe("mondayOf", () => {
  it("returns the Monday of the week, Monday to Sunday", () => {
    expect(mondayOf("2026-12-03")).toBe("2026-11-30"); // Thursday
    expect(mondayOf("2026-11-30")).toBe("2026-11-30"); // Monday itself
    expect(mondayOf("2026-12-06")).toBe("2026-11-30"); // Sunday belongs to the week before it
    expect(mondayOf("2027-01-01")).toBe("2026-12-28"); // across a year end
  });

  it("lists the seven days", () => {
    expect(weekDays("2026-11-30")).toEqual(["2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06"]);
  });
});

describe("buildWeek", () => {
  const days = weekDays("2026-11-30");
  const e = (over: Partial<TimeEntryRow>): TimeEntryRow => ({
    source: "task", id: 1, ref_id: 10, ref_key: null, title: "GST", client_id: 1, client_name: "Beta", logged_on: "2026-11-30", minutes: 60, note: null, locked: 0, lock_reason: null, ...over,
  });

  it("makes one row per task or item with minutes per day, and totals", () => {
    const w = buildWeek(days, [
      e({ id: 1, minutes: 60 }),
      e({ id: 2, minutes: 30, logged_on: "2026-12-02" }),
      e({ id: 3, minutes: 45, ref_id: 11, title: "Bank rec", client_name: "Alpha" }),
      e({ id: 4, source: "workspace", ref_id: 10, ref_key: "OPS-3", title: "Set up", client_id: null, client_name: null, minutes: 15, locked: 1 }),
    ]);
    expect(w.rows.map((r) => r.key)).toEqual(["task-11", "task-10", "workspace-10"]); // by client, no client last
    expect(w.rows[1]!.minutes).toEqual([60, 0, 30, 0, 0, 0, 0]);
    expect(w.rows[1]!.total).toBe(90);
    expect(w.day_totals).toEqual([120, 0, 30, 0, 0, 0, 0]);
    expect(w.total).toBe(150);
    expect(w.rows[2]!.entries[0]!.locked).toBe(true);
  });
});
