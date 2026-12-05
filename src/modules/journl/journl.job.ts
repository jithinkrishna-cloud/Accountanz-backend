import { execute, query } from "../../database/connection.js";
import type { JobRunner } from "../../jobs/job-runner.js";
import { logger } from "../../utils/logger.js";
import { journlConfigured } from "./journl.config.js";
import { todayIst } from "./journl.money.js";
import { enqueueRefresh, type RefreshTrigger } from "./journl.queue.js";
import { runRefresh } from "./journl.refresh.js";

const IST_MS = 330 * 60_000;
/** 02:00 IST on the IST date `d`, as a UTC instant. */
const twoAmIst = (d: string) => new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10), 2, 0) - IST_MS);

export interface DueInput {
  id: number;
  status: string;
  lastNightlyAt: Date | null;
  lastWeeklyAt: Date | null;
}

/**
 * Which connected companies need their nightly (02:00 IST, current financial year) or weekly (Sunday 02:00 IST,
 * previous year) refresh. Only a successful run of that kind counts, so a manual refresh never stands in for it,
 * and a night missed while the server was down is caught up at the next check.
 */
export function dueRuns(now: Date, connections: DueInput[]): { id: number; trigger: "nightly" | "weekly"; dedupe: string }[] {
  const today = todayIst(now);
  const dow = new Date(`${today}T00:00:00Z`).getUTCDay(); // 0 = Sunday, by IST date
  let nightlyAt = twoAmIst(today);
  let nightlyDate = today;
  if (now < nightlyAt) {
    nightlyDate = todayIst(new Date(now.getTime() - 86_400_000));
    nightlyAt = twoAmIst(nightlyDate);
  }
  // The most recent Sunday 02:00 IST that has passed.
  let sunday = new Date(Date.parse(`${today}T00:00:00Z`) - dow * 86_400_000).toISOString().slice(0, 10);
  if (now < twoAmIst(sunday)) sunday = new Date(Date.parse(`${sunday}T00:00:00Z`) - 7 * 86_400_000).toISOString().slice(0, 10);
  const weeklyAt = twoAmIst(sunday);

  return connections
    .filter((c) => c.status === "connected")
    .flatMap((c) => [
      ...(!c.lastNightlyAt || c.lastNightlyAt < nightlyAt ? [{ id: c.id, trigger: "nightly" as const, dedupe: nightlyDate }] : []),
      ...(!c.lastWeeklyAt || c.lastWeeklyAt < weeklyAt ? [{ id: c.id, trigger: "weekly" as const, dedupe: sunday }] : []),
    ]);
}

const utc = (v: string | null) => (v ? new Date(`${v.replace(" ", "T")}Z`) : null);

/** Deletes connections disconnected more than 90 days ago; their summaries go with them (ON DELETE CASCADE). */
export async function purgeDisconnected(): Promise<number> {
  const r = await execute(`DELETE FROM journl_connections WHERE status = 'disconnected' AND disconnected_at < UTC_TIMESTAMP() - INTERVAL 90 DAY`);
  return r.affectedRows;
}

/** Queues the due refreshes; each is its own job, so one client's failure stays on its own job and connection. */
export async function scheduleRefreshes(now = new Date()) {
  if (!journlConfigured()) return 0;
  const rows = await query<{ id: number; status: string; last_nightly_at: string | null; last_weekly_at: string | null }>(
    `SELECT id, status, last_nightly_at, last_weekly_at FROM journl_connections WHERE status = 'connected'`,
  );
  const due = dueRuns(now, rows.map((r) => ({ id: r.id, status: r.status, lastNightlyAt: utc(r.last_nightly_at), lastWeeklyAt: utc(r.last_weekly_at) })));
  // The key is unique per connection, kind and night, so a refresh is never queued twice for the same night.
  for (const d of due) await enqueueRefresh(d.id, d.trigger, null, d.dedupe);
  return due.length;
}

export function registerJournlJobs(runner: JobRunner) {
  runner.recurring("journl.schedule", {
    everySeconds: 3600,
    firstDelaySeconds: 60,
    run: async () => {
      const queued = await scheduleRefreshes();
      const purged = await purgeDisconnected();
      if (queued || purged) logger.info({ queued, purged }, "JournL refreshes scheduled");
    },
  });
  runner.oneOff("journl.refresh", {
    leaseSeconds: 900,
    run: async ({ payload }) => {
      const p = payload as { connectionId: number; trigger: RefreshTrigger; requestedBy: number | null };
      return runRefresh(p.connectionId, p.trigger, p.requestedBy);
    },
  });
}
