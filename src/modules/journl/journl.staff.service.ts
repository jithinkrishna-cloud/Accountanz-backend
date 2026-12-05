import { execute, withTransaction } from "../../database/connection.js";
import type { AuthUser } from "../../types/auth.types.js";
import { AppError } from "../../utils/app-error.js";
import { requireClientAccess } from "../access/client-access.js";
import { recordAudit } from "../audit/audit.service.js";
import { journlGet, type JVoucher } from "./journl.client.js";
import { addDays, monthEnd } from "./journl.money.js";
import { enqueueRefresh } from "./journl.queue.js";
import { findConnectionByClient } from "./journl.repository.js";
import { getAccessToken, ReconnectRequired, RefreshCancelled } from "./journl.tokens.js";
import { summary } from "./journl.views.js";

export async function staffSummary(actor: AuthUser, clientId: number, month?: string) {
  await requireClientAccess(actor, clientId);
  return summary(clientId, month);
}

/**
 * Refresh now: at most once every 5 minutes per client. The slot is claimed and the job queued in one transaction,
 * so the limit holds across servers and a failed enqueue never leaves a claimed slot.
 */
export async function requestRefresh(actor: AuthUser, clientId: number) {
  await requireClientAccess(actor, clientId);
  const conn = await findConnectionByClient(clientId);
  if (!conn) throw AppError.notFound("JournL connection");
  if (conn.status !== "connected") throw AppError.conflict(conn.status === "disconnected" ? "JournL is disconnected" : "JournL needs to be reconnected first");
  await withTransaction(async (db) => {
    const r = await execute(
      `UPDATE journl_connections SET last_manual_refresh_at = UTC_TIMESTAMP()
       WHERE id = ? AND status = 'connected' AND (last_manual_refresh_at IS NULL OR last_manual_refresh_at < UTC_TIMESTAMP() - INTERVAL 5 MINUTE)`,
      [conn.id],
      db,
    );
    if (!r.affectedRows) throw new AppError("RATE_LIMITED", "Refreshed less than 5 minutes ago. Try again shortly.");
    await enqueueRefresh(conn.id, "manual", actor.id, new Date().toISOString(), db);
    await recordAudit(actor, { action: "JournL refresh requested", entityType: "JournlConnection", entityId: conn.id, clientId }, db);
  });
  return { queued: true };
}

export interface VoucherRow {
  id: string;
  date: string | null;
  voucherNo: string;
  type: string | null;
  narration: string | null;
  /** This ledger's line amount when filtered by ledger (credit positive), else the voucher total. */
  amount: string | null;
}

const PAGE = 50;
const SCAN = 200; // JournL page size while filtering
const encode = (c: { j: string | null; skip: number }) => Buffer.from(JSON.stringify(c)).toString("base64url");
function decode(raw?: string): { j: string | null; skip: number } {
  if (!raw) return { j: null, skip: 0 };
  try {
    const c = JSON.parse(Buffer.from(raw, "base64url").toString()) as { j?: unknown; skip?: unknown };
    return { j: typeof c.j === "string" ? c.j : null, skip: Number.isInteger(c.skip) && Number(c.skip) >= 0 ? Number(c.skip) : 0 };
  } catch {
    throw new AppError("VALIDATION_ERROR", "Invalid cursor");
  }
}

/**
 * One month's vouchers for a ledger, read live from JournL and dropped after the response (nothing is stored).
 * JournL can only filter vouchers by date, so the month is paged and filtered here; the cursor remembers the
 * JournL page and how many matches of it were already returned, so no voucher repeats or goes missing.
 */
export async function ledgerVouchers(actor: AuthUser, clientId: number, month: string, ledgerId: string, rawCursor?: string) {
  await requireClientAccess(actor, clientId);
  const conn = await findConnectionByClient(clientId);
  if (!conn || conn.status !== "connected") throw AppError.conflict("JournL isn't connected, so voucher detail can't be read");
  const from = `${month}-01`;
  const to = monthEnd(from);
  let { j, skip } = decode(rawCursor);
  const out: VoucherRow[] = [];
  try {
    for (;;) {
      const token = await getAccessToken(conn.id, conn.grant_id);
      const { body } = await journlGet<{ data: JVoucher[]; hasMore?: boolean; nextCursor?: string | null }>(
        token,
        `/companies/${encodeURIComponent(conn.journl_company_id)}/vouchers`,
        { from, to, include: "children", limit: SCAN, cursor: j ?? undefined },
      );
      const matches = body.data
        .filter((v) => !v.deleted)
        .flatMap((v) => {
          const lines = (v.lines ?? []).filter((l) => String(l.ledgerId) === ledgerId);
          if (!lines.length) return [];
          const amount = lines.reduce((s, l) => s + Number(l.ledAmount), 0);
          return [{ id: v.id, date: v.date?.slice(0, 10) ?? null, voucherNo: v.voucherNo || v.number, type: v.typeName ?? v.type, narration: v.narration, amount: amount.toFixed(2) }];
        });
      const take = matches.slice(skip, skip + (PAGE - out.length));
      out.push(...take);
      const usedAll = skip + take.length >= matches.length;
      if (out.length >= PAGE) {
        // Full page: resume in this JournL page if it has more matches, else at the next one.
        const next = usedAll ? (body.hasMore && body.nextCursor ? { j: body.nextCursor, skip: 0 } : null) : { j, skip: skip + take.length };
        return { data: out, nextCursor: next ? encode(next) : null };
      }
      if (!body.hasMore || !body.nextCursor) return { data: out, nextCursor: null };
      j = body.nextCursor;
      skip = 0;
    }
  } catch (err) {
    if (err instanceof ReconnectRequired || err instanceof RefreshCancelled) throw AppError.conflict("JournL access ended. Ask the company owner to reconnect.");
    throw err;
  }
}

/** Months the drill-down may ask for: real months, not in the future. */
export const validMonth = (month: string) => /^\d{4}-(0[1-9]|1[0-2])$/.test(month) && `${month}-01` <= addDays(new Date().toISOString().slice(0, 10), 1);
