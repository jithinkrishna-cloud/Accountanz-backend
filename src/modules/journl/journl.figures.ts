import type { JAccount, JAccountGroup, JBillAllocation, JStockItem, JStockValuation } from "./journl.client.js";
import { addDays, fyStart, monthEnds, toPaise, sumPaise } from "./journl.money.js";

/**
 * Pure financial calculations on JournL's read API, matching JournL's own reports. Balances are signed the JournL
 * way: credit positive, debit negative. Stock is never a ledger in JournL, so adding closing stock can't count it
 * twice. Nothing here touches the database or the network.
 */

export type Nature = "asset" | "liability" | "income" | "expense";
/** JournL's fixed default groups that hold cash (Cash-in-Hand 27, Bank Accounts 28, Bank OD A/c 17). */
export type CashKind = "cash" | "bank" | "overdraft";

export interface LedgerInfo {
  name: string;
  groupId: string | null;
  nature: Nature | null;
  groupPath: string;
  partySide: "customer" | "supplier" | null;
  cashKind: CashKind | null;
}
export type Classified = Map<string, LedgerInfo>;

const CASH_GROUPS: Record<string, CashKind> = { "27": "cash", "28": "bank", "17": "overdraft" };
const CASH_NAMES: Record<string, CashKind> = { "cash-in-hand": "cash", "cash in hand": "cash", "bank accounts": "bank", "bank od a/c": "overdraft" };

/** Gives every ledger the nature of its nearest group that has one, its group path, and whether it holds cash. */
export function classify(groups: JAccountGroup[], accounts: JAccount[]): Classified {
  const live = new Map(groups.filter((g) => !g.deleted).map((g) => [String(g.id), g]));
  const chain = (id: string | null) => {
    const out: JAccountGroup[] = [];
    const seen = new Set<string>();
    for (let g = id ? live.get(id) : undefined; g && !seen.has(String(g.id)); g = g.parentId ? live.get(String(g.parentId)) : undefined) {
      seen.add(String(g.id));
      out.push(g); // nearest first
    }
    return out;
  };
  const result: Classified = new Map();
  for (const a of accounts) {
    if (a.deleted) continue;
    const groupId = a.groupId == null ? null : String(a.groupId);
    const c = chain(groupId);
    const cashKind = c.map((g) => CASH_GROUPS[String(g.id)] ?? CASH_NAMES[g.name.trim().toLowerCase()]).find(Boolean) ?? null;
    result.set(String(a.id), {
      name: a.name,
      groupId,
      nature: c.find((g) => g.nature)?.nature ?? null,
      groupPath: c.map((g) => g.name).reverse().join(" › "),
      partySide: a.partySide ?? null,
      cashKind,
    });
  }
  return result;
}

/** A trial balance (JournL `totals.trialBalance`) as ledger id → paise. Missing ledgers are zero. */
export const balanceMap = (tb: { ledgerId: string | number; balance: string }[]) => new Map(tb.map((r) => [String(r.ledgerId), toPaise(r.balance)]));

export interface GroupAmount {
  path: string;
  nature: Nature;
  /** Paise, shown positive for the group's normal side (income and liabilities credit, expenses and assets debit). */
  amount: bigint;
}

function byGroup(entries: [LedgerInfo, bigint][]): GroupAmount[] {
  const m = new Map<string, GroupAmount>();
  for (const [info, amt] of entries) {
    if (!info.nature || amt === 0n) continue;
    const key = `${info.nature}|${info.groupPath}`;
    const g = m.get(key) ?? { path: info.groupPath || "Ungrouped", nature: info.nature, amount: 0n };
    g.amount += amt;
    m.set(key, g);
  }
  return [...m.values()].filter((g) => g.amount !== 0n).sort((a, b) => (a.amount < b.amount ? 1 : a.amount > b.amount ? -1 : 0));
}

export interface PnlInput {
  /** Balances just before the period (null when the period starts on or before the books start: all zero). */
  opening: Map<string, bigint> | null;
  closing: Map<string, bigint>;
  classified: Classified;
  openingStock: bigint;
  closingStock: bigint;
}

export function periodPnl({ opening, closing, classified, openingStock, closingStock }: PnlInput) {
  let ledgerIncome = 0n;
  let ledgerExpense = 0n;
  const entries: [LedgerInfo, bigint][] = [];
  const ids = new Set([...closing.keys(), ...(opening?.keys() ?? [])]);
  for (const id of ids) {
    const info = classified.get(id);
    if (!info || (info.nature !== "income" && info.nature !== "expense")) continue;
    const delta = (closing.get(id) ?? 0n) - (opening?.get(id) ?? 0n);
    if (info.nature === "income") {
      ledgerIncome += delta;
      entries.push([info, delta]);
    } else {
      ledgerExpense -= delta;
      entries.push([info, -delta]);
    }
  }
  return { ledgerIncome, ledgerExpense, netProfit: ledgerIncome + closingStock - ledgerExpense - openingStock, groups: byGroup(entries) };
}

export interface BalanceSheetInput {
  closing: Map<string, bigint>;
  classified: Classified;
  closingStock: bigint;
  netProfitToDate: bigint;
}

export function balanceSheet({ closing, classified, closingStock, netProfitToDate }: BalanceSheetInput) {
  let ledgerAssets = 0n;
  let liabilities = 0n;
  const cash = { cash: 0n, bank: 0n, overdraft: 0n };
  const entries: [LedgerInfo, bigint][] = [];
  for (const [id, bal] of closing) {
    const info = classified.get(id);
    if (!info) continue;
    if (info.cashKind === "overdraft") cash.overdraft += bal; // credit positive = owed to the bank
    else if (info.cashKind) cash[info.cashKind] -= bal; // debit = money held
    if (info.nature === "asset") {
      ledgerAssets -= bal;
      entries.push([info, -bal]);
    } else if (info.nature === "liability") {
      liabilities += bal;
      entries.push([info, bal]);
    }
  }
  const assets = ledgerAssets + closingStock;
  return { assets, liabilities, openingDifference: assets - liabilities - netProfitToDate, groups: byGroup(entries), cash };
}

export const stockOpeningAtBooksStart = (items: JStockItem[]) => sumPaise(items.filter((i) => !i.deleted).map((i) => toPaise(i.opening?.value)));
export const stockTotal = (v: JStockValuation) => sumPaise((v.data.items ?? []).map((i) => toPaise(i.value)));

/**
 * The dates to snapshot: month-ends of the chosen financial year(s) (current = this FY, months so far), dropping
 * months that end before the books start, plus the baseline month-end just before the first one (to give the first
 * month its opening balances; null if that is before the books start). The current month is taken as of today.
 */
export function snapshotPlan(today: string, booksStart: string | null, scope: "current" | "previous" | "both") {
  const curFy = fyStart(today);
  const prevFy = fyStart(addDays(curFy, -1));
  const from = scope === "current" ? curFy : prevFy;
  const to = scope === "previous" ? addDays(curFy, -1) : today;
  // Month-ends strictly before today; the current month (if in scope) is taken as of today instead.
  let ends = monthEnds(from, to).filter((d) => d < today);
  if (booksStart) ends = ends.filter((d) => d >= booksStart);
  const first = ends[0] ?? (scope !== "previous" ? today : null);
  let baseline: string | null = first ? addDays(`${first.slice(0, 7)}-01`, -1) : null;
  if (baseline && booksStart && baseline < booksStart) baseline = null;
  return { baseline, monthEnds: ends, includeToday: scope !== "previous" };
}

/**
 * Receivables and payables on JournL's dashboard rule (partyOutstandingService): a party's outstanding is its whole
 * ledger balance (open bills plus anything not linked to a bill), and only parties that owe on balance count, so a
 * customer in credit is not a receivable. Parties are the ledgers JournL marks as customers or suppliers.
 */
export function partyOutstanding(closing: Map<string, bigint>, classified: Classified) {
  const out = { receivable: 0n, payable: 0n, customers: 0, suppliers: 0 };
  for (const [id, bal] of closing) {
    const side = classified.get(id)?.partySide;
    if (side === "customer" && -bal > 0n) {
      out.receivable -= bal;
      out.customers += 1;
    } else if (side === "supplier" && bal > 0n) {
      out.payable += bal;
      out.suppliers += 1;
    }
  }
  return out;
}

export interface AgeingRow {
  partyLedgerId: string;
  side: "receivable" | "payable";
  notDue: bigint;
  d0_30: bigint;
  d31_60: bigint;
  d61_90: bigint;
  d90Plus: bigint;
  total: bigint;
}

const daysBetween = (a: string, b: string) => Math.round((Date.UTC(+b.slice(0, 4), +b.slice(5, 7) - 1, +b.slice(8, 10)) - Date.UTC(+a.slice(0, 4), +a.slice(5, 7) - 1, +a.slice(8, 10))) / 86_400_000);

/**
 * Outstanding bills by party and age, for the ledgers JournL marks as customers or suppliers. Bills are grouped by
 * (ledger, bill no); settled bills drop out. Age counts from the due date (else the earliest entry date); a bill due
 * after `asOf` is not due. Receivables are negative at source and reported positive. Allocations are only aggregated
 * here, never kept.
 *
 * With `closing` (balances as of `asOf`) a party's total is its ledger balance, as on JournL's dashboard: only parties
 * that owe on balance are listed, and whatever no bill accounts for (On Account) is in the total but no age bucket.
 */
export function ageing(allocations: JBillAllocation[], classified: Classified, asOf: string, closing?: Map<string, bigint>): AgeingRow[] {
  const bills = new Map<string, { ledgerId: string; amount: bigint; due: string | null; first: string | null }>();
  for (const a of allocations) {
    if (a.deleted || a.ledgerId == null) continue;
    const date = a.date?.slice(0, 10) ?? null;
    if (date && date > asOf) continue;
    const key = `${a.ledgerId}|${a.billNo}`;
    const b = bills.get(key) ?? { ledgerId: String(a.ledgerId), amount: 0n, due: null, first: null };
    b.amount += toPaise(a.amount);
    const due = a.dueDate?.slice(0, 10) ?? null;
    if (due && (!b.due || due < b.due)) b.due = due;
    if (date && (!b.first || date < b.first)) b.first = date;
    bills.set(key, b);
  }
  const sideOf = (ledgerId: string): AgeingRow["side"] | null => {
    const p = classified.get(ledgerId)?.partySide;
    return p === "customer" ? "receivable" : p === "supplier" ? "payable" : null;
  };
  const blank = (ledgerId: string, side: AgeingRow["side"]): AgeingRow => ({ partyLedgerId: ledgerId, side, notDue: 0n, d0_30: 0n, d31_60: 0n, d61_90: 0n, d90Plus: 0n, total: 0n });
  const rows = new Map<string, AgeingRow>();
  for (const b of bills.values()) {
    if (b.amount === 0n) continue;
    const s = sideOf(b.ledgerId);
    if (!s) continue; // not a customer or supplier in JournL
    const owed = s === "receivable" ? -b.amount : b.amount;
    const r = rows.get(b.ledgerId) ?? blank(b.ledgerId, s);
    const ref = b.due ?? b.first;
    const late = ref ? daysBetween(ref, asOf) : 0;
    if (b.due && b.due > asOf) r.notDue += owed;
    else if (late <= 30) r.d0_30 += owed;
    else if (late <= 60) r.d31_60 += owed;
    else if (late <= 90) r.d61_90 += owed;
    else r.d90Plus += owed;
    r.total += owed;
    rows.set(b.ledgerId, r);
  }
  if (!closing) return [...rows.values()].filter((r) => r.total !== 0n);

  // The ledger balance is the party's outstanding; parties that don't owe on balance are left out.
  const out: AgeingRow[] = [];
  const ids = new Set([...rows.keys(), ...[...closing.keys()].filter((id) => sideOf(id))]);
  for (const id of ids) {
    const s = sideOf(id)!;
    const bal = closing.get(id) ?? 0n;
    const owed = s === "receivable" ? -bal : bal;
    if (owed <= 0n) continue;
    out.push({ ...(rows.get(id) ?? blank(id, s)), total: owed });
  }
  return out;
}
