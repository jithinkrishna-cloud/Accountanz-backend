import { query, queryOne } from "../../database/connection.js";
import { journlConfigured } from "./journl.config.js";
import { connectionView, type ConnectionView } from "./journl.connection.service.js";
import { addDays, fyStart, monthEnd, todayIst } from "./journl.money.js";
import { findConnectionByClient } from "./journl.repository.js";

/** What JournL's API doesn't provide, said plainly instead of shown as zero. */
export const NOT_AVAILABLE = ["Bank reconciliation", "Period lock", "GST and TDS summaries", "Draft and pending vouchers"] as const;

/** DECIMAL columns come back as numbers; the API sends money as 2-decimal strings (null = not known). */
const m = (v: unknown) => (v == null ? null : Number(v).toFixed(2));

interface SnapshotRow {
  id: number;
  period_month: string;
  as_of: string;
  is_current_period: number;
  taken_at: string;
  refresh_failed: number;
  debit_total: number | null;
  credit_total: number | null;
  ledger_income: number | null;
  ledger_expense: number | null;
  opening_stock: number | null;
  closing_stock: number | null;
  net_profit: number | null;
  assets: number | null;
  liabilities: number | null;
  net_profit_to_date: number | null;
  opening_difference: number | null;
  receivables: number | null;
  payables: number | null;
  receivable_bills: number | null;
  payable_bills: number | null;
  cash_in_hand: number | null;
  bank_balance: number | null;
  bank_overdraft: number | null;
  unbalanced_vouchers: number | null;
  voucher_counts: { total: number; month: number | null } | string | null;
  pnl_groups: { path: string; nature: string; amount: string }[] | string | null;
  bs_groups: { path: string; nature: string; amount: string }[] | string | null;
}

const json = <T,>(v: T | string | null): T | null => (typeof v === "string" ? (JSON.parse(v) as T) : v);
const month = (periodMonth: string) => periodMonth.slice(0, 7);
const utcIso = (v: string | null) => (v ? new Date(`${v.replace(" ", "T")}Z`).toISOString() : null);

const SNAPSHOT_COLS = `id, period_month, as_of, is_current_period, taken_at, refresh_failed, debit_total, credit_total, ledger_income, ledger_expense,
  opening_stock, closing_stock, net_profit, assets, liabilities, net_profit_to_date, opening_difference, receivables, payables, receivable_bills,
  payable_bills, cash_in_hand, bank_balance, bank_overdraft, unbalanced_vouchers, voucher_counts, pnl_groups, bs_groups`;

export const snapshotsFor = (connectionId: number) =>
  query<SnapshotRow>(`SELECT ${SNAPSHOT_COLS} FROM journl_snapshots WHERE connection_id = ? AND is_baseline = FALSE ORDER BY period_month`, [connectionId]);

/** One month's figures as the API shows them (also what gets frozen when results are published). */
export function monthFigures(s: SnapshotRow) {
  const stockChange = s.closing_stock != null && s.opening_stock != null ? Number(s.closing_stock) - Number(s.opening_stock) : null;
  return {
    month: month(s.period_month),
    asOf: s.as_of,
    isCurrentPeriod: Boolean(s.is_current_period),
    takenAt: utcIso(s.taken_at),
    refreshFailed: Boolean(s.refresh_failed),
    income: m(s.ledger_income),
    expenses: m(s.ledger_expense),
    openingStock: m(s.opening_stock),
    closingStock: m(s.closing_stock),
    stockChange: m(stockChange),
    netProfit: m(s.net_profit),
    cash: { inHand: m(s.cash_in_hand), bank: m(s.bank_balance), overdraft: m(s.bank_overdraft) },
    outstanding: { receivables: m(s.receivables), receivableBills: s.receivable_bills, payables: m(s.payables), payableBills: s.payable_bills },
    pnlGroups: json(s.pnl_groups) ?? [],
  };
}

export type MonthFigures = ReturnType<typeof monthFigures>;

/** P&L movement per ledger for one snapshot (this month's balance less the previous snapshot's), largest first. */
async function ledgerMovements(connectionId: number, snap: SnapshotRow, prev: SnapshotRow | undefined) {
  const rows = await query<{ ledger_id: string; name: string; group_path: string | null; nature: string; amount: number }>(
    `SELECT a.ledger_id, a.name, a.group_path, a.nature,
            COALESCE(cur.balance, 0) - COALESCE(prev.balance, 0) AS amount
       FROM journl_accounts a
       LEFT JOIN journl_snapshot_balances cur ON cur.snapshot_id = ? AND cur.ledger_id = a.ledger_id
       LEFT JOIN journl_snapshot_balances prev ON prev.snapshot_id = ? AND prev.ledger_id = a.ledger_id
      WHERE a.connection_id = ? AND a.nature IN ('income', 'expense')
     HAVING amount <> 0
      ORDER BY ABS(amount) DESC LIMIT 60`,
    [snap.id, prev?.id ?? 0, connectionId],
  );
  // Income is credit (positive); show expenses positive too.
  return rows.map((r) => ({ ledgerId: r.ledger_id, name: r.name, groupPath: r.group_path ?? "", nature: r.nature, amount: m(r.nature === "expense" ? -r.amount : r.amount)! }));
}

/**
 * Everything the staff client page shows for one month (default: the current month, else the latest one). Read from
 * the stored summaries only: the page works while JournL is down, and says how old the figures are.
 */
export async function summary(clientId: number, wanted?: string) {
  const configured = journlConfigured();
  const conn = await findConnectionByClient(clientId);
  const connection: ConnectionView | null = conn ? await connectionView(clientId) : null;
  const base = { configured, connection, notAvailable: [...NOT_AVAILABLE] };
  if (!conn) return { ...base, months: [], period: null };

  const snaps = await snapshotsFor(conn.id);
  const months = snaps.map((s) => ({ month: month(s.period_month), isCurrentPeriod: Boolean(s.is_current_period), refreshFailed: Boolean(s.refresh_failed) }));
  const snap = (wanted && snaps.find((s) => month(s.period_month) === wanted)) || snaps.find((s) => s.is_current_period) || snaps.at(-1);
  if (!snap) return { ...base, months, period: null, lastActivityAt: utcIso(conn.last_activity_at) };

  const i = snaps.indexOf(snap);
  const prev = i > 0 && month(snaps[i - 1]!.period_month) === month(addDays(snap.period_month, -1)) ? snaps[i - 1] : undefined;
  const fy = fyStart(snap.period_month);
  const fyEnd = addDays(`${Number(fy.slice(0, 4)) + 1}-04-01`, -1);
  const trend = snaps
    .filter((s) => s.period_month >= fy && s.period_month <= fyEnd)
    .map((s) => ({
      month: month(s.period_month),
      income: m(s.ledger_income),
      expenses: m(s.ledger_expense),
      netProfit: m(s.net_profit),
      vouchers: json(s.voucher_counts)?.month ?? null,
      isCurrentPeriod: Boolean(s.is_current_period),
      refreshFailed: Boolean(s.refresh_failed),
    }));
  const ageingRows = await query<{ party_ledger_id: string; party_name: string; side: "receivable" | "payable"; not_due: number; d0_30: number; d31_60: number; d61_90: number; d90_plus: number; total: number; as_of: string }>(
    `SELECT party_ledger_id, party_name, side, not_due, d0_30, d31_60, d61_90, d90_plus, total, as_of FROM journl_ageing WHERE connection_id = ? ORDER BY total DESC`,
    [conn.id],
  );
  const ageing = (side: "receivable" | "payable") =>
    ageingRows
      .filter((r) => r.side === side)
      .map((r) => ({ partyLedgerId: r.party_ledger_id, partyName: r.party_name, notDue: m(r.not_due), d0_30: m(r.d0_30), d31_60: m(r.d31_60), d61_90: m(r.d61_90), d90Plus: m(r.d90_plus), total: m(r.total) }));

  return {
    ...base,
    months,
    lastActivityAt: utcIso(conn.last_activity_at),
    period: monthFigures(snap),
    previous: prev ? monthFigures(prev) : null,
    pnl: { ledgers: await ledgerMovements(conn.id, snap, prev) },
    balanceSheet: {
      assets: m(snap.assets),
      liabilities: m(snap.liabilities),
      closingStock: m(snap.closing_stock),
      netProfitToDate: m(snap.net_profit_to_date),
      openingDifference: m(snap.opening_difference),
      groups: json(snap.bs_groups) ?? [],
    },
    trend,
    ageing: { asOf: ageingRows[0]?.as_of ?? null, receivable: ageing("receivable"), payable: ageing("payable") },
    checks: { unbalancedVouchers: snap.unbalanced_vouchers ?? 0, debitTotal: m(snap.debit_total), creditTotal: m(snap.credit_total) },
  };
}

/** The snapshot for one month, for publishing (null when there is none). */
export async function snapshotForMonth(clientId: number, wanted: string) {
  const conn = await findConnectionByClient(clientId);
  if (!conn) return null;
  const row = await queryOne<SnapshotRow>(
    `SELECT ${SNAPSHOT_COLS} FROM journl_snapshots WHERE connection_id = ? AND period_month = ? AND is_baseline = FALSE`,
    [conn.id, `${wanted}-01`],
  );
  return row ? { conn, snap: row } : null;
}

/** A month that has ended and was read as of its last day: the only kind of month whose results can be published. */
export const isClosedMonth = (s: { as_of: string; is_current_period: number; period_month: string }) =>
  !s.is_current_period && s.as_of === monthEnd(s.period_month) && s.as_of < todayIst();
