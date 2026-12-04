import type { PoolConnection } from "mysql2/promise";
import { queryOne } from "../../database/connection.js";

/** A leave that is being covered right now (cover started, not cancelled, today within its dates). */
export const coveringSql = (alias: string) =>
  `${alias}.applied_at IS NOT NULL AND ${alias}.cancelled_at IS NULL AND CURDATE() BETWEEN ${alias}.start_date AND ${alias}.end_date`;

/**
 * Whether `userId` is covering today for `ownerId`. The cover may then work on the owner's open tasks; the tasks
 * stay the owner's. Kept free of other module imports so task code can use it cheaply.
 */
export async function isCovering(userId: number, ownerId: number | null, db?: PoolConnection) {
  if (!ownerId || ownerId === userId) return false;
  const row = await queryOne<{ id: number }>(
    `SELECT id FROM staff_leaves l WHERE ${coveringSql("l")} AND l.cover_user_id = ? AND l.user_id = ? LIMIT 1`,
    [userId, ownerId],
    db,
  );
  return row != null;
}
