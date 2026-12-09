import { AsyncLocalStorage } from "node:async_hooks";
import type { PoolConnection } from "mysql2/promise";
import { execute, query, queryOne, withTransaction, type Param } from "../../database/connection.js";
import { logger } from "../../utils/logger.js";
import { RULE_BY_CODE } from "../compliance/compliance.rules.js";
import type { StatusCategory } from "../projects/project.types.js";

/**
 * Accounting tasks and compliance filings on the client's Workspace board.
 *
 * Every task, and every filing the team handles, gets one linked item on the client's primary space
 * (project_items.source_task_id / source_filing_id, both UNIQUE). The task or filing stays the source of truth:
 * after every change to it, `syncTaskItem` / `syncFilingItem` mirror its status, owner, due date and title onto the
 * item. They write the item directly (never through the board's own service) so nothing calls back into the source.
 * Moving a linked item on the board goes the other way, through the source's own rules (see item.service).
 */

export type Lane = "todo" | "doing" | "review" | "done";
export type SourceKind = "task" | "filing";

export const TASK_LANE: Record<string, Lane> = { todo: "todo", in_progress: "doing", returned: "doing", submitted: "review", approved: "done" };
export const FILING_LANE: Record<string, Lane> = { upcoming: "todo", in_progress: "doing", waiting_client: "doing", filed: "done", not_applicable: "done" };

const OPEN_FILING = ["upcoming", "in_progress", "waiting_client"];
const TASK_TO_ITEM_PRIORITY: Record<string, string> = { urgent: "highest", high: "high", medium: "medium", low: "low" };

// ── Lanes: the space's own statuses, grouped the way the accounting workflow needs ──

interface StatusRef {
  id: number;
  name: string;
  category: StatusCategory;
}

/** Each lane's status in this space. Statuses are editable per space, so lanes go by category, and "review" by name. */
export async function spaceLanes(spaceId: number, conn?: PoolConnection) {
  const statuses = await query<StatusRef>(`SELECT id, name, category FROM project_statuses WHERE space_id = ? ORDER BY position, id`, [spaceId], conn);
  const of = (c: StatusCategory) => statuses.filter((s) => s.category === c);
  const doingAll = of("in_progress");
  const isReview = (s: StatusRef) => /review/i.test(s.name);
  const todo = of("todo")[0] ?? statuses[0]!;
  const doing = doingAll.find((s) => !isReview(s)) ?? doingAll[0] ?? todo;
  // No status named for review: the last in-progress one stands for it, when there are two or more.
  const review = doingAll.find(isReview) ?? (doingAll.length > 1 ? doingAll[doingAll.length - 1]! : doing);
  const done = of("done")[0] ?? statuses[statuses.length - 1]!;
  const lanes: Record<Lane, StatusRef> = { todo, doing, review, done };
  /** The lane a status belongs to (for a move on the board). */
  const laneOf = (statusId: number): Lane => {
    const s = statuses.find((x) => x.id === statusId);
    if (!s || s.category === "todo") return "todo";
    if (s.category === "done") return "done";
    return s.id === review.id && review.id !== doing.id ? "review" : isReview(s) ? "review" : "doing";
  };
  return { lanes, laneOf };
}

// ── Writing the linked item ──

interface LinkedItem {
  id: number;
  space_id: number;
  status_id: number;
  title: string;
  assignee_id: number | null;
  due_date: string | null;
  priority: string;
}

interface Desired {
  clientId: number;
  title: string;
  description: string | null;
  lane: Lane;
  assigneeId: number | null;
  dueDate: string | null;
  /** Null: the board owns the priority (filings have none). */
  priority: string | null;
}

const primarySpaceOf = (clientId: number, conn: PoolConnection) =>
  queryOne<{ id: number }>(`SELECT id FROM project_spaces WHERE primary_client_id = ? AND archived_at IS NULL`, [clientId], conn);

const logActivity = (itemId: number, action: string, field: string | null, oldV: string | null, newV: string | null, conn: PoolConnection, actorId: number | null = null) =>
  execute(`INSERT INTO project_item_activity (item_id, actor_id, action, field, old_value, new_value) VALUES (?, ?, ?, ?, ?, ?)`, [itemId, actorId, action, field, oldV?.slice(0, 500) ?? null, newV?.slice(0, 500) ?? null], conn);

const userName = async (id: number | null, conn: PoolConnection) => (id ? ((await queryOne<{ n: string }>(`SELECT full_name AS n FROM users WHERE id = ?`, [id], conn))?.n ?? null) : null);

/**
 * A change someone makes on the board (moving a card, picking an assignee) is carried out by the task or filing, whose
 * sync then updates the card. Inside `asBoardAction` that sync credits the person, not "Accountanz", and leaves the
 * column to the board's own move, which places the card where it was dropped and records the move under their name.
 */
const boardAction = new AsyncLocalStorage<{ itemId: number; actorId: number }>();
export const asBoardAction = <T>(itemId: number, actorId: number, fn: () => Promise<T>) => boardAction.run({ itemId, actorId }, fn);

const isDup = (e: unknown) => (e as { code?: string })?.code === "ER_DUP_ENTRY";

async function upsert(kind: SourceKind, sourceId: number, want: Desired, mayCreate: boolean, conn: PoolConnection): Promise<number | null> {
  const column = kind === "task" ? "source_task_id" : "source_filing_id";
  const item = await queryOne<LinkedItem>(
    `SELECT id, space_id, status_id, title, assignee_id, due_date, priority FROM project_items WHERE ${column} = ? FOR UPDATE`,
    [sourceId],
    conn,
  );

  if (!item) {
    if (!mayCreate) return null;
    const space = await primarySpaceOf(want.clientId, conn);
    if (!space) return null; // no board yet (e.g. not active): the reconcile links it once the space exists
    const { lanes } = await spaceLanes(space.id, conn);
    const status = lanes[want.lane];
    const number = (await queryOne<{ n: number }>(`SELECT next_item_number AS n FROM project_spaces WHERE id = ? FOR UPDATE`, [space.id], conn))!.n;
    const rank = ((await queryOne<{ r: number | null }>(`SELECT MAX(\`rank\`) AS r FROM project_items WHERE space_id = ?`, [space.id], conn))?.r ?? 0) + 1024;
    try {
      const r = await execute(
        `INSERT INTO project_items (space_id, number, type, title, description, status_id, priority, assignee_id, reporter_id, client_id, ${column}, due_date, \`rank\`, resolved_at)
         VALUES (?, ?, 'task', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ${status.category === "done" ? "UTC_TIMESTAMP()" : "NULL"})`,
        [space.id, number, want.title.slice(0, 255), want.description, status.id, want.priority ?? "medium", want.assigneeId, want.clientId, sourceId, want.dueDate, rank],
        conn,
      );
      await execute(`UPDATE project_spaces SET next_item_number = next_item_number + 1 WHERE id = ?`, [space.id], conn);
      await logActivity(r.insertId, "created", null, null, kind === "task" ? "From an accounting task" : "From a compliance filing", conn);
      return r.insertId;
    } catch (e) {
      if (isDup(e)) return null; // linked by a concurrent run: one item per source, kept by the unique key
      throw e;
    }
  }

  // Mirror what the source owns. The status only changes when the source moved to another lane, so a card the team
  // placed in one of several equivalent statuses stays where they put it.
  const { lanes, laneOf } = await spaceLanes(item.space_id, conn);
  const by = boardAction.getStore();
  const fromBoard = by?.itemId === item.id;
  const sets: Record<string, Param> = {};
  const log: [string, string | null, string | null][] = [];
  let resolved: boolean | undefined;
  if (!fromBoard && laneOf(item.status_id) !== want.lane) {
    const to = lanes[want.lane];
    const from = await queryOne<{ name: string }>(`SELECT name FROM project_statuses WHERE id = ?`, [item.status_id], conn);
    sets.status_id = to.id;
    resolved = to.category === "done";
    log.push(["status", from?.name ?? null, to.name]);
  }
  if (want.title.slice(0, 255) !== item.title) {
    sets.title = want.title.slice(0, 255);
    log.push(["title", item.title, want.title]);
  }
  if (want.assigneeId !== item.assignee_id) {
    sets.assignee_id = want.assigneeId;
    log.push(["assignee", await userName(item.assignee_id, conn), await userName(want.assigneeId, conn)]);
  }
  if ((want.dueDate ?? null) !== (item.due_date ?? null)) {
    sets.due_date = want.dueDate;
    log.push(["due_date", item.due_date, want.dueDate]);
  }
  if (want.priority && want.priority !== item.priority) {
    sets.priority = want.priority;
    log.push(["priority", item.priority, want.priority]);
  }
  const cols = Object.keys(sets);
  if (!cols.length) return item.id;
  const extra = resolved === undefined ? [] : [resolved ? "resolved_at = COALESCE(resolved_at, UTC_TIMESTAMP())" : "resolved_at = NULL"];
  await execute(`UPDATE project_items SET ${[...cols.map((c) => `\`${c}\` = ?`), ...extra].join(", ")} WHERE id = ?`, [...Object.values(sets), item.id], conn);
  for (const [field, o, n] of log) {
    if (fromBoard) await logActivity(item.id, "updated", field, o, n, conn, by!.actorId);
    else await logActivity(item.id, "synced", field, o, n, conn);
  }
  return item.id;
}

// ── Sources ──

/** Mirrors one accounting task onto its board item, creating the item when needed. Run inside the task's transaction. */
export async function syncTaskItem(taskId: number, conn: PoolConnection) {
  const t = await queryOne<{ id: number; client_id: number; title: string; description: string | null; period: string; status: string; priority: string; assignee_id: number | null; due_date: string | null }>(
    `SELECT id, client_id, title, description, period, status, priority, assignee_id, due_date FROM tasks WHERE id = ?`,
    [taskId],
    conn,
  );
  if (!t) return null;
  return upsert(
    "task",
    t.id,
    {
      clientId: t.client_id,
      title: t.title,
      description: [t.description, `Accounting task for ${t.period}. Work, submit and review it on the task itself.`].filter(Boolean).join("\n\n"),
      lane: TASK_LANE[t.status] ?? "todo",
      assigneeId: t.assignee_id,
      dueDate: t.due_date,
      priority: TASK_TO_ITEM_PRIORITY[t.priority] ?? "medium",
    },
    true,
    conn,
  );
}

/**
 * Mirrors one compliance filing onto its board item. Only filings the team handles get an item, and only while they
 * are open; an existing item keeps being mirrored whatever happens to the filing.
 */
export async function syncFilingItem(filingId: number, conn: PoolConnection) {
  const f = await queryOne<{ id: number; client_id: number; rule_code: string; period_label: string; status: string; handled_by: string; assignee_id: number | null; due_date: string }>(
    `SELECT id, client_id, rule_code, period_label, status, handled_by, assignee_id, due_date FROM compliance_filings WHERE id = ?`,
    [filingId],
    conn,
  );
  if (!f) return null;
  const rule = RULE_BY_CODE.get(f.rule_code);
  return upsert(
    "filing",
    f.id,
    {
      clientId: f.client_id,
      title: `${rule?.name ?? f.rule_code} · ${f.period_label}`,
      description: [rule?.description, `Compliance filing for ${f.period_label}. Mark it filed on the filing, with the acknowledgement number and proof.`].filter(Boolean).join("\n\n"),
      lane: FILING_LANE[f.status] ?? "todo",
      assigneeId: f.assignee_id,
      dueDate: f.due_date,
      priority: null,
    },
    f.handled_by === "team" && OPEN_FILING.includes(f.status),
    conn,
  );
}

/**
 * What the task and filing services call after a write, inside their transaction. The board never blocks accounting
 * work: a failure is logged and the reconcile puts the item right on its next run.
 */
export async function mirrorTask(taskId: number, conn: PoolConnection) {
  try {
    await syncTaskItem(taskId, conn);
  } catch (err) {
    logger.warn({ err, taskId }, "Couldn't mirror task onto the Workspace board");
  }
}

export async function mirrorFiling(filingId: number, conn: PoolConnection) {
  try {
    await syncFilingItem(filingId, conn);
  } catch (err) {
    logger.warn({ err, filingId }, "Couldn't mirror filing onto the Workspace board");
  }
}

/** For writes made outside a transaction: mirror in one of its own. */
export const syncFilingItemNow = (filingId: number) => withTransaction((conn) => syncFilingItem(filingId, conn));
export const mirrorFilingNow = (filingId: number) => withTransaction((conn) => mirrorFiling(filingId, conn));

/**
 * Safety net and backfill, idempotent: links open work that has no item yet (e.g. the client's board was created after
 * the work, or work from before this feature) and re-mirrors items whose source changed since. One transaction per
 * record so a failure skips one record, not the run.
 */
export async function reconcileClient(clientId: number) {
  const tasks = await query<{ id: number }>(
    `SELECT t.id FROM tasks t LEFT JOIN project_items i ON i.source_task_id = t.id
      WHERE t.client_id = ? AND ((i.id IS NULL AND t.status <> 'approved') OR (i.id IS NOT NULL AND t.updated_at > i.updated_at))`,
    [clientId],
  );
  const filings = await query<{ id: number }>(
    `SELECT f.id FROM compliance_filings f LEFT JOIN project_items i ON i.source_filing_id = f.id
      WHERE f.client_id = ? AND ((i.id IS NULL AND f.handled_by = 'team' AND f.status IN ('upcoming','in_progress','waiting_client'))
                                 OR (i.id IS NOT NULL AND f.updated_at > i.updated_at))`,
    [clientId],
  );
  let synced = 0;
  for (const t of tasks) {
    try {
      if (await withTransaction((conn) => syncTaskItem(t.id, conn))) synced++;
    } catch (err) {
      logger.warn({ err, taskId: t.id }, "Couldn't link task to the Workspace board");
    }
  }
  for (const f of filings) {
    try {
      if (await syncFilingItemNow(f.id)) synced++;
    } catch (err) {
      logger.warn({ err, filingId: f.id }, "Couldn't link filing to the Workspace board");
    }
  }
  return synced;
}

/** Every client that has a live board. */
export async function reconcileAll() {
  let synced = 0;
  for (const s of await query<{ client_id: number }>(`SELECT primary_client_id AS client_id FROM project_spaces WHERE primary_client_id IS NOT NULL AND archived_at IS NULL`)) {
    synced += await reconcileClient(s.client_id);
  }
  return synced;
}

// ── Reading the link (board item detail) ──

export interface ItemSource {
  kind: SourceKind;
  id: number;
  status: string;
  /** Task: its reviewer. Filings have no reviewer. */
  reviewer_name: string | null;
  period: string;
  /** Filing: whether the team or the client files it. */
  handled_by: string | null;
}

export async function itemSource(item: { source_task_id: number | null; source_filing_id: number | null }): Promise<ItemSource | null> {
  if (item.source_task_id) {
    const t = await queryOne<{ id: number; status: string; period: string; reviewer_name: string | null }>(
      `SELECT t.id, t.status, t.period, r.full_name AS reviewer_name FROM tasks t LEFT JOIN users r ON r.id = t.reviewer_id WHERE t.id = ?`,
      [item.source_task_id],
    );
    return t ? { kind: "task", id: t.id, status: t.status, reviewer_name: t.reviewer_name, period: t.period, handled_by: null } : null;
  }
  if (item.source_filing_id) {
    const f = await queryOne<{ id: number; status: string; period_label: string; handled_by: string }>(
      `SELECT id, status, period_label, handled_by FROM compliance_filings WHERE id = ?`,
      [item.source_filing_id],
    );
    return f ? { kind: "filing", id: f.id, status: f.status, reviewer_name: null, period: f.period_label, handled_by: f.handled_by } : null;
  }
  return null;
}
