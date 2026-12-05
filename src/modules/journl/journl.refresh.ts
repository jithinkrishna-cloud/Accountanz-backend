import { execute, queryOne, withTransaction } from "../../database/connection.js";
import { logger } from "../../utils/logger.js";
import { journlGet, JournlError, type JAccount, type JAccountGroup, type JBillAllocation, type JStockItem, type JStockValuation, type JTotals } from "./journl.client.js";
import { ageing, balanceMap, balanceSheet, classify, partyOutstanding, periodPnl, snapshotPlan, stockOpeningAtBooksStart, stockTotal } from "./journl.figures.js";
import { addDays, fromPaise, monthStart, todayIst } from "./journl.money.js";
import { notifyReconnect } from "./journl.notify.js";
import * as repo from "./journl.repository.js";
import { getAccessToken, ReconnectRequired, RefreshCancelled } from "./journl.tokens.js";

export interface RunResult {
  status: "succeeded" | "partial" | "failed" | "cancelled" | "skipped";
  runId: number | null;
}

const PAGE = 500;
const SCOPE = { connect: "both", nightly: "current", manual: "current", weekly: "previous" } as const;

/** Thrown inside the publish transaction when the connection changed: rolls everything back. */
class NotPublished extends Error {}

interface DateRead {
  tb: Map<string, bigint>;
  totals: JTotals["data"];
  stock: bigint;
}

/**
 * Refreshes one connection's summaries. Phase 1 reads JournL and calculates everything in memory; phase 2 publishes
 * it in one transaction, and only if the connection is still connected with the grant the run started with. So a
 * run stopped by a disconnect, a reconnect or a revoked grant leaves the previous figures exactly as they were.
 * Vouchers, ledger lines and bill allocations are only aggregated in memory, never stored.
 */
export async function runRefresh(connectionId: number, trigger: repo.RunTrigger, requestedBy: number | null): Promise<RunResult> {
  const c = await repo.findConnection(connectionId);
  if (!c || c.status !== "connected") return { status: "skipped", runId: null };
  await repo.clearAbandonedRuns(connectionId);
  const runId = await repo.insertRun(connectionId, trigger, requestedBy, c.grant_id);
  if (!runId) return { status: "skipped", runId: null };

  const grantId = c.grant_id;
  const base = `/companies/${encodeURIComponent(c.journl_company_id)}`;
  const requestIds: string[] = [];

  // Every JournL request first checks the connection is still this grant: a disconnect stops the run here.
  async function get<T>(path: string, query?: Record<string, string | number | undefined>): Promise<T> {
    const row = await queryOne<{ status: string; grant_id: string }>(`SELECT status, grant_id FROM journl_connections WHERE id = ?`, [connectionId]);
    if (!row || row.status !== "connected" || row.grant_id !== grantId) throw new RefreshCancelled();
    const token = await getAccessToken(connectionId, grantId);
    const { body, requestId } = await journlGet<T>(token, base + path, query);
    if (requestId) requestIds.push(requestId);
    return body;
  }
  async function all<T>(path: string, query?: Record<string, string | number | undefined>): Promise<T[]> {
    const out: T[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await get<{ data: T[]; hasMore?: boolean; nextCursor?: string | null }>(path, { limit: PAGE, ...query, cursor });
      out.push(...page.data);
      if (!page.hasMore || !page.nextCursor) return out;
      cursor = page.nextCursor;
    }
  }

  try {
    /* ---------- phase 1: read and calculate ---------- */
    const today = todayIst();
    const booksStart = c.books_start_date?.slice(0, 10) ?? null;
    const plan = snapshotPlan(today, booksStart, SCOPE[trigger]);

    const groups = await all<JAccountGroup>("/account-groups");
    const accounts = await all<JAccount>("/accounts");
    const stockItems = await all<JStockItem>("/stock-items");
    const classified = classify(groups, accounts);
    const stockAtStart = stockOpeningAtBooksStart(stockItems);

    const dates = [...(plan.baseline ? [plan.baseline] : []), ...plan.monthEnds, ...(plan.includeToday ? [today] : [])];
    const reads = new Map<string, DateRead | null>();
    for (const d of dates) {
      try {
        const totals = (await get<JTotals>("/totals", { asOf: d })).data;
        const stock = stockTotal(await get<JStockValuation>("/stock-valuation", { asOf: d }));
        reads.set(d, { tb: balanceMap(totals.trialBalance), totals, stock });
      } catch (err) {
        if (!isOneDateFailure(err)) throw err;
        logger.warn({ connectionId, asOf: d, code: (err as JournlError).code }, "journl: one date couldn't be read");
        reads.set(d, null);
      }
    }

    const snapshots: repo.SnapshotWrite[] = [];
    const failedMonths: string[] = [];
    const shown = dates.filter((d) => d !== plan.baseline);
    for (const d of shown) {
      const i = dates.indexOf(d);
      const prevDate = i > 0 ? dates[i - 1]! : null;
      const cur = reads.get(d);
      const periodStart = monthStart(d);
      const atBooksStart = booksStart != null && periodStart <= booksStart;
      const prev = prevDate && !atBooksStart ? reads.get(prevDate) : undefined;
      // Needs the previous date's balances unless the month starts at the books start (or there is no earlier date).
      if (!cur || prev === null) {
        failedMonths.push(periodStart);
        continue;
      }
      const opening = atBooksStart || !prev ? null : prev.tb;
      const openingStock = atBooksStart || !prev ? stockAtStart : prev.stock;
      const pnl = periodPnl({ opening, closing: cur.tb, classified, openingStock, closingStock: cur.stock });
      const toDate = periodPnl({ opening: null, closing: cur.tb, classified, openingStock: stockAtStart, closingStock: cur.stock });
      const bs = balanceSheet({ closing: cur.tb, classified, closingStock: cur.stock, netProfitToDate: toDate.netProfit });
      const owing = partyOutstanding(cur.tb, classified);
      const vouchers = cur.totals.voucherCounts.reduce((n, v) => n + Number(v.vouchers), 0);
      const prevVouchers = prev ? prev.totals.voucherCounts.reduce((n, v) => n + Number(v.vouchers), 0) : null;
      const money = (p: bigint) => fromPaise(p);
      const groupsOut = (gs: { path: string; nature: string; amount: bigint }[]) => gs.map((g) => ({ path: g.path, nature: g.nature, amount: money(g.amount) }));
      snapshots.push({
        periodMonth: periodStart,
        asOf: d,
        isCurrent: d === today,
        isBaseline: false,
        debitTotal: cur.totals.debitTotal,
        creditTotal: cur.totals.creditTotal,
        ledgerIncome: money(pnl.ledgerIncome),
        ledgerExpense: money(pnl.ledgerExpense),
        openingStock: money(openingStock),
        closingStock: money(cur.stock),
        netProfit: money(pnl.netProfit),
        assets: money(bs.assets),
        liabilities: money(bs.liabilities),
        netProfitToDate: money(toDate.netProfit),
        openingDifference: money(bs.openingDifference),
        // JournL's dashboard rule (whole party balances, only parties that owe), not totals.outstanding, which nets
        // bills only. The *Bills columns hold how many customers / suppliers owe.
        receivables: money(owing.receivable),
        payables: money(owing.payable),
        receivableBills: owing.customers,
        payableBills: owing.suppliers,
        cashInHand: money(bs.cash.cash),
        bankBalance: money(bs.cash.bank),
        bankOverdraft: money(bs.cash.overdraft),
        unbalancedVouchers: cur.totals.unbalancedVouchers.length,
        // Cumulative count from JournL, and this month's (difference from the previous date) when known.
        voucherCounts: { total: vouchers, month: prevVouchers == null ? (atBooksStart ? vouchers : null) : vouchers - prevVouchers },
        pnlGroups: groupsOut(pnl.groups),
        bsGroups: groupsOut(bs.groups),
        balances: [...cur.tb].filter(([, b]) => b !== 0n).map(([l, b]) => [l, money(b)]),
      });
    }
    if (shown.length && !snapshots.length) throw new JournlError("JournL figures couldn't be read for any month", 0, "unavailable");

    const allocations = await all<JBillAllocation>("/bill-allocations");
    const ageingRows = ageing(allocations, classified, today, reads.get(today)?.tb ?? undefined).map((r) => ({
      partyLedgerId: r.partyLedgerId,
      partyName: classified.get(r.partyLedgerId)?.name ?? `Ledger ${r.partyLedgerId}`,
      side: r.side,
      notDue: fromPaise(r.notDue),
      d0_30: fromPaise(r.d0_30),
      d31_60: fromPaise(r.d31_60),
      d61_90: fromPaise(r.d61_90),
      d90Plus: fromPaise(r.d90Plus),
      total: fromPaise(r.total),
    }));

    // Latest change in the books: timestamps only, the vouchers themselves are dropped.
    const since = c.last_activity_at ? new Date(new Date(`${c.last_activity_at.replace(" ", "T")}Z`).getTime() - 86_400_000) : new Date(`${addDays(today, -90)}T00:00:00+05:30`);
    let lastActivity: Date | null = null;
    for (const v of await all<{ updatedAt: string | null }>("/vouchers", { updatedSince: since.toISOString(), include: "none" })) {
      const t = v.updatedAt ? new Date(v.updatedAt) : null;
      if (t && !Number.isNaN(t.getTime()) && (!lastActivity || t > lastActivity)) lastActivity = t;
    }
    const accountRows = accounts
      .filter((a) => !a.deleted)
      .map((a) => {
        const info = classified.get(String(a.id))!;
        return { ledgerId: String(a.id), name: a.name, groupId: info.groupId, groupPath: info.groupPath, nature: info.nature, partySide: info.partySide };
      });

    /* ---------- phase 2: publish in one transaction ---------- */
    const partial = failedMonths.length > 0;
    const warning = partial ? { code: "partial", message: `${failedMonths.length} month(s) couldn't be read from JournL; they keep their previous figures` } : null;
    await withTransaction(async (db) => {
      const row = await repo.lockConnection(db, connectionId);
      if (!row || row.status !== "connected" || row.grant_id !== grantId) throw new NotPublished();
      await repo.replaceAccounts(db, connectionId, runId, accountRows);
      for (const s of snapshots) await repo.upsertSnapshot(db, connectionId, c.journl_company_id, runId, s);
      if (snapshots.some((s) => s.isCurrent)) await repo.setCurrentPeriod(db, connectionId, monthStart(today));
      await repo.markSnapshotsFailed(db, connectionId, failedMonths);
      await repo.replaceAgeing(db, connectionId, runId, today, ageingRows);
      await repo.markRefreshed(db, connectionId, trigger, lastActivity, warning);
      await repo.finishRun(runId, partial ? "partial" : "succeeded", requestIds, warning, db);
    });
    return { status: partial ? "partial" : "succeeded", runId };
  } catch (err) {
    return stopped(err);
  }

  async function stopped(err: unknown): Promise<RunResult> {
    if (err instanceof RefreshCancelled || err instanceof NotPublished) {
      await repo.finishRun(runId!, "cancelled", requestIds, { code: "cancelled", message: "The connection changed during the refresh" });
      return { status: "cancelled", runId };
    }
    const dead = err instanceof ReconnectRequired || (err instanceof JournlError && (err.status === 404 || err.status === 401));
    if (dead) {
      if (!(err instanceof ReconnectRequired)) {
        // Only this grant's live link: never turn a disconnected row back into an active one.
        const e = err as JournlError;
        await execute(
          `UPDATE journl_connections SET status = 'needs_reconnect', last_error_code = ?, last_error_message = ?, last_attempt_at = UTC_TIMESTAMP()
           WHERE id = ? AND status = 'connected' AND grant_id = ?`,
          [e.status === 404 ? "company_not_found" : e.code.slice(0, 50), e.message.slice(0, 500), connectionId, grantId],
        );
      }
      await repo.finishRun(runId!, "failed", requestIds, { code: "reconnect_required", message: "JournL access ended" });
      await notifyReconnect(connectionId).catch((e: unknown) => logger.error({ err: e, connectionId }, "journl: reconnect notice failed"));
      return { status: "failed", runId };
    }
    const code = err instanceof JournlError ? err.code : "error";
    const message = err instanceof JournlError ? err.message : "The refresh failed";
    logger.error({ err: err instanceof JournlError ? { code: err.code, status: err.status, requestId: err.requestId } : err, connectionId }, "journl refresh failed");
    await repo.markAttemptFailed(connectionId, code, message);
    await repo.finishRun(runId!, "failed", requestIds, { code, message });
    return { status: "failed", runId };
  }
}

/** A JournL error that only spoils one date (JournL busy or down for that call); the run carries on. */
function isOneDateFailure(err: unknown) {
  return err instanceof JournlError && err.status !== 401 && err.status !== 404 && !(err instanceof ReconnectRequired);
}
