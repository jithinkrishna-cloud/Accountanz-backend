import { execute, queryOne, type Executor } from "../../database/connection.js";

export type JournlConnectionStatus = "connected" | "needs_reconnect" | "disconnected";

export interface JournlConnectionRow {
  id: number;
  client_id: number;
  journl_company_id: string;
  company_name: string;
  company_gstin: string | null;
  books_start_date: string | null;
  grant_id: string;
  refresh_token_enc: string | null;
  refresh_token_expires_at: string | null;
  status: JournlConnectionStatus;
  connected_by: number | null;
  connected_at: string;
  connected_via: "client_portal" | "staff";
  disconnected_by: number | null;
  disconnected_at: string | null;
  disconnect_reason: "staff" | "client" | "revoked_in_journl" | "company_not_found" | null;
  last_attempt_at: string | null;
  last_success_at: string | null;
  last_nightly_at: string | null;
  last_manual_refresh_at: string | null;
  last_weekly_at: string | null;
  last_activity_at: string | null;
  last_error_code: string | null;
  last_error_message: string | null;
  reconnect_notified_at: string | null;
}

const COLUMNS = `id, client_id, journl_company_id, company_name, company_gstin, books_start_date, grant_id, refresh_token_enc,
  refresh_token_expires_at, status, connected_by, connected_at, connected_via, disconnected_by, disconnected_at, disconnect_reason,
  last_attempt_at, last_success_at, last_nightly_at, last_manual_refresh_at, last_weekly_at, last_activity_at, last_error_code,
  last_error_message, reconnect_notified_at`;

export const findConnectionByClient = (clientId: number, db?: Executor) =>
  queryOne<JournlConnectionRow>(`SELECT ${COLUMNS} FROM journl_connections WHERE client_id = ?`, [clientId], db);

export const findConnection = (id: number, db?: Executor) =>
  queryOne<JournlConnectionRow>(`SELECT ${COLUMNS} FROM journl_connections WHERE id = ?`, [id], db);

/** Row-locks the connection until `db`'s transaction ends. `db` must be a connection inside a transaction. */
export const lockConnection = (db: Executor, id: number) =>
  queryOne<JournlConnectionRow>(`SELECT ${COLUMNS} FROM journl_connections WHERE id = ? FOR UPDATE`, [id], db);

export const saveRefreshToken = (db: Executor, id: number, enc: string, expiresAt: Date) =>
  execute(`UPDATE journl_connections SET refresh_token_enc = ?, refresh_token_expires_at = ? WHERE id = ?`, [enc, expiresAt, id], db);

export const markNeedsReconnect = (db: Executor, id: number, code: string, message: string) =>
  execute(
    `UPDATE journl_connections SET status = 'needs_reconnect', last_error_code = ?, last_error_message = ?, last_attempt_at = UTC_TIMESTAMP()
     WHERE id = ?`,
    [code.slice(0, 50), message.slice(0, 500), id],
    db,
  );

/** The client's connection row, locked until `db`'s transaction ends (null when the client never connected). */
export const lockConnectionByClient = (db: Executor, clientId: number) =>
  queryOne<JournlConnectionRow>(`SELECT ${COLUMNS} FROM journl_connections WHERE client_id = ? FOR UPDATE`, [clientId], db);

/** The active (connected or needs_reconnect) link for a JournL company, whichever client holds it. */
export const findActiveByCompany = (companyId: string, db?: Executor) =>
  queryOne<JournlConnectionRow>(`SELECT ${COLUMNS} FROM journl_connections WHERE active_company_id = ?`, [companyId], db);

export interface ConnectedFields {
  clientId: number;
  companyId: string;
  companyName: string;
  companyGstin: string | null;
  booksStartDate: string | null;
  grantId: string;
  connectedBy: number;
  via: "client_portal" | "staff";
}

const RESET_STATE = `refresh_token_enc = NULL, refresh_token_expires_at = NULL, status = 'connected',
  connected_at = UTC_TIMESTAMP(), disconnected_by = NULL, disconnected_at = NULL, disconnect_reason = NULL,
  last_attempt_at = NULL, last_success_at = NULL, last_nightly_at = NULL, last_manual_refresh_at = NULL,
  last_weekly_at = NULL, last_activity_at = NULL, last_error_code = NULL, last_error_message = NULL,
  reconnect_notified_at = NULL`;

/**
 * Makes the client's row a fresh `connected` link (reusing its row on reconnect) and returns its id. Plain INSERT or
 * UPDATE by id, never ON DUPLICATE KEY: that would also fire on the active-company unique key and rewrite another
 * client's row. A company already active elsewhere fails with ER_DUP_ENTRY instead.
 */
export async function saveConnected(db: Executor, existingId: number | null, f: ConnectedFields): Promise<number> {
  const values = [f.companyId, f.companyName.slice(0, 200), f.companyGstin, f.booksStartDate, f.grantId, f.connectedBy, f.via];
  if (existingId) {
    await execute(
      `UPDATE journl_connections SET journl_company_id = ?, company_name = ?, company_gstin = ?, books_start_date = ?, grant_id = ?,
         connected_by = ?, connected_via = ?, ${RESET_STATE}
       WHERE id = ?`,
      [...values, existingId],
      db,
    );
    return existingId;
  }
  const r = await execute(
    `INSERT INTO journl_connections (journl_company_id, company_name, company_gstin, books_start_date, grant_id, connected_by,
       connected_via, client_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [...values, f.clientId],
    db,
  );
  return r.insertId;
}

export const markDisconnected = (db: Executor, id: number, by: number | null, reason: "staff" | "client") =>
  execute(
    `UPDATE journl_connections SET status = 'disconnected', disconnected_at = UTC_TIMESTAMP(), disconnected_by = ?,
       disconnect_reason = ?, refresh_token_enc = NULL, refresh_token_expires_at = NULL
     WHERE id = ?`,
    [by, reason, id],
    db,
  );

export const setClientAccountingSoftware = (db: Executor, clientId: number, software: "journl") =>
  execute(`UPDATE clients SET accounting_software = ? WHERE id = ?`, [software, clientId], db);

/* ---------------- refresh runs (overlap guard) ---------------- */

export type RunTrigger = "connect" | "nightly" | "weekly" | "manual";
export type RunStatus = "succeeded" | "partial" | "failed" | "cancelled";

/** A run still "running" after 20 minutes (longer than the job's 15-minute lease) is treated as abandoned. */
export const clearAbandonedRuns = (connectionId: number) =>
  execute(
    `UPDATE journl_refresh_runs SET status = 'failed', error_code = 'abandoned', error_message = 'The refresh stopped without finishing',
       finished_at = UTC_TIMESTAMP(), running_key = NULL
     WHERE connection_id = ? AND running_key IS NOT NULL AND started_at < UTC_TIMESTAMP() - INTERVAL 20 MINUTE`,
    [connectionId],
  );

/** Claims the connection's single running slot. Returns the run id, or null when another run holds the slot. */
export async function insertRun(connectionId: number, trigger: RunTrigger, requestedBy: number | null, grantId: string): Promise<number | null> {
  try {
    const r = await execute(
      "INSERT INTO journl_refresh_runs (connection_id, `trigger`, requested_by, grant_id, running_key) VALUES (?, ?, ?, ?, ?)",
      [connectionId, trigger, requestedBy, grantId, connectionId],
    );
    return r.insertId;
  } catch (err) {
    if ((err as { code?: string }).code === "ER_DUP_ENTRY") return null;
    throw err;
  }
}

export const finishRun = (runId: number, status: RunStatus, requestIds: string[], error: { code: string; message: string } | null, db?: Executor) =>
  execute(
    `UPDATE journl_refresh_runs SET status = ?, finished_at = UTC_TIMESTAMP(), running_key = NULL, journl_request_ids = ?,
       error_code = ?, error_message = ?
     WHERE id = ?`,
    [status, JSON.stringify(requestIds.slice(0, 200)), error?.code.slice(0, 50) ?? null, error?.message.slice(0, 500) ?? null, runId],
    db,
  );

/** Records a failed attempt on the connection (the previous figures stay as they were). */
export const markAttemptFailed = (connectionId: number, code: string, message: string) =>
  execute(
    `UPDATE journl_connections SET last_attempt_at = UTC_TIMESTAMP(), last_error_code = ?, last_error_message = ? WHERE id = ?`,
    [code.slice(0, 50), message.slice(0, 500), connectionId],
  );

/* ---------------- publishing a run's summaries ---------------- */

export interface AccountWrite {
  ledgerId: string;
  name: string;
  groupId: string | null;
  groupPath: string;
  nature: string | null;
  partySide: string | null;
}

export interface SnapshotWrite {
  periodMonth: string;
  asOf: string;
  isCurrent: boolean;
  isBaseline: boolean;
  debitTotal: string;
  creditTotal: string;
  ledgerIncome: string | null;
  ledgerExpense: string | null;
  openingStock: string | null;
  closingStock: string;
  netProfit: string | null;
  assets: string;
  liabilities: string;
  netProfitToDate: string;
  openingDifference: string;
  receivables: string;
  payables: string;
  receivableBills: number;
  payableBills: number;
  cashInHand: string;
  bankBalance: string;
  bankOverdraft: string;
  unbalancedVouchers: number;
  voucherCounts: unknown;
  pnlGroups: unknown;
  bsGroups: unknown;
  balances: [string, string][];
}

export interface AgeingWrite {
  partyLedgerId: string;
  partyName: string;
  side: "receivable" | "payable";
  notDue: string;
  d0_30: string;
  d31_60: string;
  d61_90: string;
  d90Plus: string;
  total: string;
}

const chunks = <T,>(xs: T[], n: number) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

export async function replaceAccounts(db: Executor, connectionId: number, runId: number, rows: AccountWrite[]) {
  await execute(`DELETE FROM journl_accounts WHERE connection_id = ?`, [connectionId], db);
  for (const part of chunks(rows, 500)) {
    await execute(
      `INSERT INTO journl_accounts (connection_id, ledger_id, name, group_id, group_path, nature, party_side, run_id) VALUES ${part.map(() => "(?, ?, ?, ?, ?, ?, ?, ?)").join(", ")}`,
      part.flatMap((a) => [connectionId, a.ledgerId, a.name.slice(0, 255), a.groupId, a.groupPath.slice(0, 500), a.nature, a.partySide, runId]),
      db,
    );
  }
}

/** Upserts one month's snapshot and replaces its trial balance. A month once shown is never demoted to a baseline. */
export async function upsertSnapshot(db: Executor, connectionId: number, companyId: string, runId: number, s: SnapshotWrite) {
  const cols = {
    as_of: s.asOf, is_current_period: s.isCurrent, run_id: runId, journl_company_id: companyId,
    debit_total: s.debitTotal, credit_total: s.creditTotal, ledger_income: s.ledgerIncome, ledger_expense: s.ledgerExpense,
    opening_stock: s.openingStock, closing_stock: s.closingStock, net_profit: s.netProfit, assets: s.assets, liabilities: s.liabilities,
    net_profit_to_date: s.netProfitToDate, opening_difference: s.openingDifference, receivables: s.receivables, payables: s.payables,
    receivable_bills: s.receivableBills, payable_bills: s.payableBills, cash_in_hand: s.cashInHand, bank_balance: s.bankBalance,
    bank_overdraft: s.bankOverdraft, unbalanced_vouchers: s.unbalancedVouchers, voucher_counts: JSON.stringify(s.voucherCounts),
    pnl_groups: JSON.stringify(s.pnlGroups), bs_groups: JSON.stringify(s.bsGroups),
  };
  const names = Object.keys(cols);
  await execute(
    `INSERT INTO journl_snapshots (connection_id, period_month, is_baseline, taken_at, refresh_failed, ${names.join(", ")})
     VALUES (?, ?, ?, UTC_TIMESTAMP(), FALSE, ${names.map(() => "?").join(", ")})
     ON DUPLICATE KEY UPDATE is_baseline = is_baseline AND VALUES(is_baseline), taken_at = UTC_TIMESTAMP(), refresh_failed = FALSE,
       ${names.map((n) => `${n} = VALUES(${n})`).join(", ")}`,
    [connectionId, s.periodMonth, s.isBaseline, ...(Object.values(cols) as (string | number | boolean | null)[])],
    db,
  );
  const row = await queryOne<{ id: number }>(`SELECT id FROM journl_snapshots WHERE connection_id = ? AND period_month = ?`, [connectionId, s.periodMonth], db);
  await execute(`DELETE FROM journl_snapshot_balances WHERE snapshot_id = ?`, [row!.id], db);
  for (const part of chunks(s.balances, 1000)) {
    await execute(
      `INSERT INTO journl_snapshot_balances (snapshot_id, ledger_id, balance) VALUES ${part.map(() => "(?, ?, ?)").join(", ")}`,
      part.flatMap(([l, b]) => [row!.id, l, b]),
      db,
    );
  }
}

/** Only one month is "month to date" at a time. */
export const setCurrentPeriod = (db: Executor, connectionId: number, periodMonth: string) =>
  execute(`UPDATE journl_snapshots SET is_current_period = (period_month = ?) WHERE connection_id = ?`, [periodMonth, connectionId], db);

/** Months that couldn't be re-read keep their previous figures, marked as not refreshed. */
export const markSnapshotsFailed = (db: Executor, connectionId: number, periodMonths: string[]) =>
  periodMonths.length
    ? execute(`UPDATE journl_snapshots SET refresh_failed = TRUE WHERE connection_id = ? AND period_month IN (${periodMonths.map(() => "?").join(", ")})`, [connectionId, ...periodMonths], db)
    : Promise.resolve();

export async function replaceAgeing(db: Executor, connectionId: number, runId: number, asOf: string, rows: AgeingWrite[]) {
  await execute(`DELETE FROM journl_ageing WHERE connection_id = ?`, [connectionId], db);
  for (const part of chunks(rows, 500)) {
    await execute(
      `INSERT INTO journl_ageing (connection_id, party_ledger_id, party_name, side, not_due, d0_30, d31_60, d61_90, d90_plus, total, as_of, run_id)
       VALUES ${part.map(() => "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").join(", ")}`,
      part.flatMap((r) => [connectionId, r.partyLedgerId, r.partyName.slice(0, 255), r.side, r.notDue, r.d0_30, r.d31_60, r.d61_90, r.d90Plus, r.total, asOf, runId]),
      db,
    );
  }
}

export const markRefreshed = (db: Executor, connectionId: number, trigger: RunTrigger, lastActivityAt: Date | null, error: { code: string; message: string } | null) =>
  execute(
    `UPDATE journl_connections SET last_attempt_at = UTC_TIMESTAMP(), last_success_at = UTC_TIMESTAMP(),
       last_nightly_at = IF(? = 'nightly', UTC_TIMESTAMP(), last_nightly_at), last_weekly_at = IF(? = 'weekly', UTC_TIMESTAMP(), last_weekly_at),
       last_activity_at = COALESCE(?, last_activity_at), last_error_code = ?, last_error_message = ?
     WHERE id = ?`,
    [trigger, trigger, lastActivityAt, error?.code.slice(0, 50) ?? null, error?.message.slice(0, 500) ?? null, connectionId],
    db,
  );
