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
