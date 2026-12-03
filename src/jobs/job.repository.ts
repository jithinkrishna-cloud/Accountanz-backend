import type { PoolConnection } from "mysql2/promise";
import { execute, pool, query, withTransaction, type Executor } from "../database/connection.js";

export interface ClaimedJob {
  id: number;
  job_key: string;
  kind: string;
  payload: unknown;
  recurring_seconds: number | null;
  attempts: number;
  max_attempts: number;
  lease_seconds: number;
  /** Taken over from a worker whose lease ran out (it crashed or hung mid-run). */
  recovered: boolean;
}

export interface JobRow {
  id: number;
  job_key: string;
  kind: string;
  recurring_seconds: number | null;
  run_at: string;
  status: "pending" | "running" | "succeeded" | "failed" | "dead";
  attempts: number;
  max_attempts: number;
  locked_by: string | null;
  locked_until: string | null;
  last_started_at: string | null;
  last_finished_at: string | null;
  last_success_at: string | null;
  last_duration_ms: number | null;
  consecutive_failures: number;
  last_error: string | null;
  last_error_at: string | null;
}

/** One-off retries: 1, 5 and 30 minutes after a failure, then dead. */
export const RETRY_BACKOFF_SECONDS = [60, 300, 1800] as const;
const NOW = "UTC_TIMESTAMP(3)";

/** Creates or updates a recurring job's row. Its next run time is kept (pulled in if the interval got shorter). */
export async function upsertRecurring(kind: string, everySeconds: number, firstDelaySeconds: number, leaseSeconds: number) {
  await execute(
    `INSERT INTO jobs (job_key, kind, recurring_seconds, run_at, lease_seconds, max_attempts)
     VALUES (?, ?, ?, ${NOW} + INTERVAL ? SECOND, ?, 1) AS new
     ON DUPLICATE KEY UPDATE
       recurring_seconds = new.recurring_seconds,
       lease_seconds = new.lease_seconds,
       run_at = LEAST(jobs.run_at, ${NOW} + INTERVAL new.recurring_seconds SECOND),
       status = IF(jobs.status = 'running', 'running', 'pending')`,
    [kind, kind, everySeconds, firstDelaySeconds, leaseSeconds],
  );
}

/**
 * Queues a one-off job. The same key twice is the same job: the second call changes nothing.
 * Pass `db` (a transaction connection) to queue the job atomically with the caller's own writes.
 */
export async function enqueue(
  key: string,
  kind: string,
  payload: unknown,
  opts: { runAt?: Date; maxAttempts?: number; leaseSeconds?: number } = {},
  db: Executor = pool,
) {
  const r = await execute(
    `INSERT IGNORE INTO jobs (job_key, kind, payload, run_at, max_attempts, lease_seconds) VALUES (?, ?, ?, ?, ?, ?)`,
    [key, kind, JSON.stringify(payload ?? null), (opts.runAt ?? new Date()).toISOString().slice(0, 23).replace("T", " "), opts.maxAttempts ?? RETRY_BACKOFF_SECONDS.length + 1, opts.leaseSeconds ?? 300],
    db,
  );
  return r.affectedRows === 1;
}

/** Asks for a job to run as soon as a worker is free (a recurring job then carries on at its interval). */
export async function runSoon(key: string) {
  const r = await execute(`UPDATE jobs SET run_at = ${NOW} WHERE job_key = ? AND status IN ('pending', 'running')`, [key]);
  return r.affectedRows === 1;
}

/**
 * Atomically takes up to `limit` due jobs of the given kinds for this worker: pending ones, and running ones whose
 * lease ran out. SKIP LOCKED means two workers claiming at the same moment never get the same job.
 */
export async function claimDue(workerId: string, kinds: string[], limit: number): Promise<ClaimedJob[]> {
  if (!kinds.length || limit < 1) return [];
  return withTransaction(async (conn) => {
    const rows = await query<Omit<ClaimedJob, "recovered"> & { status: string; locked_by: string | null }>(
      `SELECT id, job_key, kind, payload, recurring_seconds, attempts, max_attempts, lease_seconds, status, locked_by
         FROM jobs
        WHERE kind IN (${kinds.map(() => "?").join(", ")})
          AND run_at <= ${NOW}
          AND (status = 'pending' OR (status = 'running' AND locked_until < ${NOW}))
        ORDER BY run_at, id
        LIMIT ?
        FOR UPDATE SKIP LOCKED`,
      [...kinds, limit],
      conn,
    );
    const claimed: ClaimedJob[] = [];
    for (const r of rows) {
      const recovered = r.status === "running";
      if (recovered && r.recurring_seconds === null && r.attempts >= r.max_attempts) {
        // It died on its last try: no tries left.
        await abandon(conn, r.id, `Stopped without finishing on ${r.locked_by ?? "a worker"} (lease expired) on the last attempt`);
        continue;
      }
      await execute(
        `UPDATE jobs SET status = 'running', locked_by = ?, locked_until = ${NOW} + INTERVAL lease_seconds SECOND,
                attempts = attempts + 1, last_started_at = ${NOW}
                ${recovered ? `, consecutive_failures = consecutive_failures + 1, last_error = ?, last_error_at = ${NOW}` : ""}
          WHERE id = ?`,
        recovered ? [workerId, `Stopped without finishing on ${r.locked_by ?? "a worker"} (lease expired); taken over`, r.id] : [workerId, r.id],
        conn,
      );
      claimed.push({ ...r, attempts: r.attempts + 1, recovered });
    }
    return claimed;
  });
}

const abandon = (conn: PoolConnection, id: number, reason: string) =>
  execute(
    `UPDATE jobs SET status = 'dead', locked_by = NULL, locked_until = NULL, consecutive_failures = consecutive_failures + 1, last_error = ?, last_error_at = ${NOW} WHERE id = ?`,
    [reason, id],
    conn,
  );

/** Keeps the lease while the job runs. False = this worker no longer holds it. */
export async function heartbeat(id: number, workerId: string) {
  const r = await execute(`UPDATE jobs SET locked_until = ${NOW} + INTERVAL lease_seconds SECOND WHERE id = ? AND locked_by = ? AND status = 'running'`, [id, workerId]);
  return r.affectedRows === 1;
}

/**
 * The run finished. Only counts if this worker still holds the job (fencing): a worker that lost its lease and
 * finishes late changes nothing. Recurring jobs go back to pending for the interval after this run started (like
 * setInterval); a failed one-off waits for its backoff or, out of tries, becomes dead.
 */
export async function finish(id: number, workerId: string, outcome: { ok: true } | { ok: false; error: string }, durationMs: number) {
  const nextRecurring = `GREATEST(last_started_at + INTERVAL recurring_seconds SECOND, ${NOW})`;
  if (outcome.ok) {
    const r = await execute(
      `UPDATE jobs SET status = IF(recurring_seconds IS NULL, 'succeeded', 'pending'),
              run_at = IF(recurring_seconds IS NULL, run_at, ${nextRecurring}),
              locked_by = NULL, locked_until = NULL, last_finished_at = ${NOW}, last_success_at = ${NOW},
              last_duration_ms = ?, consecutive_failures = 0
        WHERE id = ? AND locked_by = ? AND status = 'running'`,
      [durationMs, id, workerId],
    );
    return r.affectedRows === 1;
  }
  const backoff = `ELT(LEAST(attempts, ${RETRY_BACKOFF_SECONDS.length}), ${RETRY_BACKOFF_SECONDS.join(", ")})`;
  const r = await execute(
    `UPDATE jobs SET
            status = CASE WHEN recurring_seconds IS NOT NULL THEN 'pending' WHEN attempts >= max_attempts THEN 'dead' ELSE 'pending' END,
            run_at = CASE WHEN recurring_seconds IS NOT NULL THEN ${nextRecurring} WHEN attempts >= max_attempts THEN run_at
                          ELSE ${NOW} + INTERVAL ${backoff} SECOND END,
            locked_by = NULL, locked_until = NULL, last_finished_at = ${NOW}, last_duration_ms = ?,
            consecutive_failures = consecutive_failures + 1, last_error = ?, last_error_at = ${NOW}
      WHERE id = ? AND locked_by = ? AND status = 'running'`,
    [durationMs, outcome.error.slice(0, 2000), id, workerId],
  );
  return r.affectedRows === 1;
}

export const listJobs = () =>
  query<JobRow>(
    `SELECT id, job_key, kind, recurring_seconds, run_at, status, attempts, max_attempts, locked_by, locked_until, last_started_at, last_finished_at,
            last_success_at, last_duration_ms, consecutive_failures, last_error, last_error_at
       FROM jobs WHERE recurring_seconds IS NOT NULL OR status <> 'succeeded' ORDER BY recurring_seconds IS NULL, kind, id DESC LIMIT 200`,
  );

/** Housekeeping: finished one-off jobs after 30 days. */
export async function purgeFinishedJobs() {
  return (await execute(`DELETE FROM jobs WHERE recurring_seconds IS NULL AND status IN ('succeeded', 'dead') AND COALESCE(last_finished_at, created_at) < ${NOW} - INTERVAL 30 DAY LIMIT 5000`)).affectedRows;
}

/** Housekeeping: delivery ledger rows after 400 days (longer than any reminder could repeat). */
export async function purgeOldDeliveries() {
  return (await execute(`DELETE FROM email_deliveries WHERE first_attempt_at < ${NOW} - INTERVAL 400 DAY LIMIT 5000`)).affectedRows;
}
