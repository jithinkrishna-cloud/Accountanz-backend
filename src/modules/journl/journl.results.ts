import { execute, query, queryOne, withTransaction } from "../../database/connection.js";
import type { AuthUser } from "../../types/auth.types.js";
import { AppError } from "../../utils/app-error.js";
import { isClientReviewer, requireClientAccess } from "../access/client-access.js";
import { recordAudit } from "../audit/audit.service.js";
import { monthLabel, notifyInApp } from "../notifications/inbox.service.js";
import { isClosedMonth, monthFigures, snapshotForMonth, type MonthFigures } from "./journl.views.js";

/**
 * The financial results a client sees. The assigned team writes a commentary for a closed month; a reviewer on the
 * client (finance manager, reviewer, CFO) or an admin publishes it, which freezes that month's summary figures. The
 * client sees only published months, exactly as approved, even if the books change later. A reviewer can withdraw a
 * published month to correct it, then publish it again.
 */

interface ResultRow {
  id: number;
  period_month: string;
  status: "draft" | "published";
  commentary: string | null;
  figures: MonthFigures | string | null;
  source_taken_at: string | null;
  updated_at: string;
  updated_by_name: string | null;
  published_at: string | null;
  published_by_name: string | null;
}

const COLS = `r.id, r.period_month, r.status, r.commentary, r.figures, r.source_taken_at, r.updated_at, r.published_at,
  ub.full_name AS updated_by_name, pb.full_name AS published_by_name`;
const FROM = `FROM journl_published_results r LEFT JOIN users ub ON ub.id = r.updated_by LEFT JOIN users pb ON pb.id = r.published_by`;
const utcIso = (v: string | null) => (v ? new Date(`${v.replace(" ", "T")}Z`).toISOString() : null);

function view(r: ResultRow) {
  return {
    month: r.period_month.slice(0, 7),
    status: r.status,
    commentary: r.commentary,
    figures: typeof r.figures === "string" ? (JSON.parse(r.figures) as MonthFigures) : r.figures,
    figuresReadAt: utcIso(r.source_taken_at),
    updatedAt: utcIso(r.updated_at),
    updatedBy: r.updated_by_name,
    publishedAt: utcIso(r.published_at),
    publishedBy: r.published_by_name,
  };
}
export type ResultView = ReturnType<typeof view>;

const findResult = (clientId: number, month: string) => queryOne<ResultRow>(`SELECT ${COLS} ${FROM} WHERE r.client_id = ? AND r.period_month = ?`, [clientId, `${month}-01`]);

/** Staff: the month's result (draft or published) and whether this person may publish it. */
export async function resultForStaff(actor: AuthUser, clientId: number, month: string) {
  await requireClientAccess(actor, clientId);
  const r = await findResult(clientId, month);
  return { result: r ? view(r) : null, canPublish: await isClientReviewer(actor, clientId) };
}

/** Anyone working on the client writes or edits the commentary of a month not yet published. */
export async function saveCommentary(actor: AuthUser, clientId: number, month: string, commentary: string) {
  await requireClientAccess(actor, clientId);
  const existing = await findResult(clientId, month);
  if (existing?.status === "published") throw AppError.conflict("These results are published. Withdraw them first to change the commentary.");
  await execute(
    `INSERT INTO journl_published_results (client_id, period_month, commentary, updated_by) VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE commentary = VALUES(commentary), updated_by = VALUES(updated_by), updated_at = UTC_TIMESTAMP()`,
    [clientId, `${month}-01`, commentary, actor.id],
  );
  return resultForStaff(actor, clientId, month);
}

export async function publish(actor: AuthUser, clientId: number, month: string) {
  await requireClientAccess(actor, clientId);
  if (!(await isClientReviewer(actor, clientId))) throw AppError.forbidden("Only a reviewer on this client (finance manager, reviewer or CFO), or an admin, can publish results");
  const found = await snapshotForMonth(clientId, month);
  if (!found) throw AppError.conflict("There are no JournL figures for this month yet.");
  if (!isClosedMonth(found.snap)) throw AppError.conflict("Only a month that has ended can be published. Wait for the month-end figures.");
  if (found.snap.refresh_failed) throw AppError.conflict("The last refresh couldn't read this month from JournL. Refresh the figures before publishing.");
  if (found.conn.status !== "connected") throw AppError.conflict("JournL isn't connected for this client, so the figures can't be confirmed as current.");
  const figures = monthFigures(found.snap);

  await withTransaction(async (db) => {
    const r = await queryOne<{ status: string; commentary: string | null }>(
      `SELECT status, commentary FROM journl_published_results WHERE client_id = ? AND period_month = ? FOR UPDATE`,
      [clientId, `${month}-01`],
      db,
    );
    if (r?.status === "published") throw AppError.conflict("These results are already published.");
    if (!r?.commentary?.trim()) throw new AppError("VALIDATION_ERROR", "Write a short commentary for the client before publishing", { fieldErrors: { commentary: ["Write a short commentary for the client"] } });
    await execute(
      `UPDATE journl_published_results SET status = 'published', figures = ?, source_taken_at = ?, published_by = ?, published_at = UTC_TIMESTAMP()
       WHERE client_id = ? AND period_month = ?`,
      [JSON.stringify(figures), found.snap.taken_at, actor.id, clientId, `${month}-01`],
      db,
    );
    await recordAudit(actor, { action: "Financial results published", entityType: "JournlResults", clientId, details: `Month ${month}` }, db);
  });
  const users = await query<{ user_id: number }>(`SELECT user_id FROM client_users WHERE client_id = ?`, [clientId]);
  await notifyInApp(
    users.map((u) => u.user_id),
    {
      event: `journl-results:${clientId}:${month}:${Date.now()}`,
      category: "document",
      title: `Your financial results for ${monthLabel(month)} are ready`,
      body: "Your accountant has reviewed the month and added a commentary.",
      clientId,
      link: "/app/financials",
    },
  );
  return resultForStaff(actor, clientId, month);
}

/** A reviewer takes published results back (to correct them); the client stops seeing that month. */
export async function withdraw(actor: AuthUser, clientId: number, month: string) {
  await requireClientAccess(actor, clientId);
  if (!(await isClientReviewer(actor, clientId))) throw AppError.forbidden("Only a reviewer on this client, or an admin, can withdraw results");
  const r = await execute(
    `UPDATE journl_published_results SET status = 'draft', figures = NULL, source_taken_at = NULL, published_by = NULL, published_at = NULL
     WHERE client_id = ? AND period_month = ? AND status = 'published'`,
    [clientId, `${month}-01`],
  );
  if (!r.affectedRows) throw AppError.conflict("These results aren't published.");
  await recordAudit(actor, { action: "Financial results withdrawn", entityType: "JournlResults", clientId, details: `Month ${month}` });
  return resultForStaff(actor, clientId, month);
}

/** Client portal: published months only, newest first. Never draft commentary or live figures. */
export async function publishedForClient(clientId: number) {
  const rows = await query<ResultRow>(`SELECT ${COLS} ${FROM} WHERE r.client_id = ? AND r.status = 'published' ORDER BY r.period_month DESC LIMIT 24`, [clientId]);
  return rows.map(view).map(({ updatedAt: _u, updatedBy: _b, status: _s, ...rest }) => rest);
}

/** Client portal: whether the books are linked and when they were last read. No figures, errors or ids. */
export async function journlPortalStatus(clientId: number) {
  const c = await queryOne<{ status: string; company_name: string; last_success_at: string | null }>(
    `SELECT status, company_name, last_success_at FROM journl_connections WHERE client_id = ?`,
    [clientId],
  );
  return c ? { status: c.status, companyName: c.company_name, lastSyncAt: utcIso(c.last_success_at) } : null;
}
