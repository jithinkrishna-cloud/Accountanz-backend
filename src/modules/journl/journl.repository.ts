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
