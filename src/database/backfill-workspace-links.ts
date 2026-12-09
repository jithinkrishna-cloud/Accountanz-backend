/**
 * One-off backfill after migration 064: puts existing open accounting tasks and team-handled compliance filings onto
 * their client's Workspace board. Idempotent: a second run links nothing. Run with --dry-run first to see the counts.
 *
 *   npm run db:backfill-board -- --dry-run
 *   npm run db:backfill-board
 */
import { pool, query } from "./connection.js";
import { reconcileAll } from "../modules/project-items/item.sources.js";
import { logger } from "../utils/logger.js";

async function main() {
  const dryRun = process.argv.includes("--dry-run");

  const [tasks] = await query<{ n: number }>(
    `SELECT COUNT(*) AS n FROM tasks t
       JOIN project_spaces s ON s.primary_client_id = t.client_id AND s.archived_at IS NULL
       LEFT JOIN project_items i ON i.source_task_id = t.id
      WHERE i.id IS NULL AND t.status <> 'approved'`,
  );
  const [filings] = await query<{ n: number }>(
    `SELECT COUNT(*) AS n FROM compliance_filings f
       JOIN project_spaces s ON s.primary_client_id = f.client_id AND s.archived_at IS NULL
       LEFT JOIN project_items i ON i.source_filing_id = f.id
      WHERE i.id IS NULL AND f.handled_by = 'team' AND f.status IN ('upcoming','in_progress','waiting_client')`,
  );
  // Open work for a client with no live board can't be linked until the board exists (it is linked then, automatically).
  const noBoard = await query<{ client_id: number; open_tasks: number }>(
    `SELECT t.client_id, COUNT(*) AS open_tasks FROM tasks t
       LEFT JOIN project_spaces s ON s.primary_client_id = t.client_id AND s.archived_at IS NULL
      WHERE s.id IS NULL AND t.status <> 'approved'
      GROUP BY t.client_id`,
  );

  logger.info({ tasksToLink: Number(tasks.n), filingsToLink: Number(filings.n), clientsWithoutBoard: noBoard }, "Workspace board backfill");
  if (!dryRun) {
    const synced = await reconcileAll();
    logger.info({ synced }, "Workspace board backfill complete");
  }
  await pool.end();
}

main().catch((err) => {
  logger.error(err, "Workspace board backfill failed");
  process.exit(1);
});
