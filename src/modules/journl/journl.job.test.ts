import { describe, expect, it } from "vitest";
import { dueRuns } from "./journl.job.js";

const at = (iso: string) => new Date(iso);
const c = (lastNightlyAt: string | null, lastWeeklyAt: string | null = "2026-12-06T00:00:00Z", status = "connected") => ({
  id: 1,
  status,
  lastNightlyAt: lastNightlyAt ? at(lastNightlyAt) : null,
  lastWeeklyAt: lastWeeklyAt ? at(lastWeeklyAt) : null,
});
const nightly = (now: string, conn: ReturnType<typeof c>) => dueRuns(at(now), [conn]).filter((d) => d.trigger === "nightly");

describe("journl schedule", () => {
  // 02:05 IST on 3 Dec = 2026-12-02T20:35Z.
  const lastNight = "2026-12-02T20:35:00Z";

  it("nightly is due from 02:00 IST, once per night", () => {
    expect(nightly("2026-12-03T20:29:00Z", c(lastNight))).toEqual([]); // 01:59 IST on 4 Dec
    expect(nightly("2026-12-03T20:31:00Z", c(lastNight))).toEqual([{ id: 1, trigger: "nightly", dedupe: "2026-12-04" }]);
  });

  it("a manual refresh doesn't stand in for the nightly run", () => {
    // Manual refresh at 02:30 IST on 4 Dec doesn't move lastNightlyAt, so nightly is still due.
    expect(nightly("2026-12-03T21:30:00Z", c(lastNight))).toHaveLength(1);
  });

  it("only connected companies are refreshed", () => {
    expect(dueRuns(at("2026-12-03T20:31:00Z"), [c(null, null, "needs_reconnect"), c(null, null, "disconnected")])).toEqual([]);
  });

  it("weekly is due on Sunday after 02:00 IST", () => {
    const due = dueRuns(at("2026-12-05T21:00:00Z"), [c("2026-12-05T20:35:00Z", "2026-11-28T21:00:00Z")]); // 02:30 IST Sun 6 Dec
    expect(due).toEqual([{ id: 1, trigger: "weekly", dedupe: "2026-12-06" }]);
    expect(dueRuns(at("2026-12-05T20:00:00Z"), [c("2026-12-04T20:35:00Z", "2026-11-28T21:00:00Z")]).filter((d) => d.trigger === "weekly")).toEqual([]); // 01:30 IST Sun
  });
});
