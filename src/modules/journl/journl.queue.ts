import { pool, type Executor } from "../../database/connection.js";
import { enqueue } from "../../jobs/job.repository.js";

export type RefreshTrigger = "connect" | "nightly" | "weekly" | "manual";

/**
 * Queues a `journl.refresh` job. `dedupe` makes the key unique per run request: the IST date for nightly, the
 * Sunday's date for weekly, and the request timestamp for connect and manual, so the same nightly run is never
 * queued twice whichever server notices it. Pass the transaction connection to queue it atomically.
 */
export function enqueueRefresh(connectionId: number, trigger: RefreshTrigger, requestedBy: number | null, dedupe: string, db: Executor = pool) {
  return enqueue(
    `journl.refresh:${connectionId}:${trigger}:${dedupe}`,
    "journl.refresh",
    { connectionId, trigger, requestedBy },
    { maxAttempts: 2, leaseSeconds: 900 },
    db,
  );
}
