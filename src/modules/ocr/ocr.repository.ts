import type { PoolConnection } from "mysql2/promise";
import { execute, pool, query, queryOne, type Param } from "../../database/connection.js";

type Db = PoolConnection | typeof pool;

/** As stored. DECIMAL columns arrive as strings (mysql2), dates as YYYY-MM-DD. */
export interface ExtractionRow {
  id: number;
  document_id: number;
  client_id: number;
  status: "queued" | "processing" | "ready" | "verified" | "failed" | "discarded";
  ocr_document_id: string | null;
  attempts: number;
  error_message: string | null;
  voucher_type: string | null;
  party_name: string | null;
  party_gstin: string | null;
  invoice_number: string | null;
  invoice_date: string | null;
  taxable_amount: string | null;
  gst_rate: string | null;
  gst_amount: string | null;
  total_amount: string | null;
  suggested_ledger: string | null;
  suggested_group: string | null;
  confidence: string | null;
  line_items: { description?: string; quantity?: number; rate?: number; amount?: number }[] | null;
  verified_by: number | null;
  verified_by_name: string | null;
  verified_at: string | null;
  created_at: string;
  updated_at: string;
  // From the document
  file_name: string;
  category: string;
  period: string | null;
  mime_type: string | null;
  file_path: string;
}

const SELECT = `
  SELECT x.id, x.document_id, x.client_id, x.status, x.ocr_document_id, x.attempts, x.error_message, x.voucher_type, x.party_name,
         x.party_gstin, x.invoice_number, x.invoice_date, x.taxable_amount, x.gst_rate, x.gst_amount, x.total_amount,
         x.suggested_ledger, x.suggested_group, x.confidence, x.line_items, x.verified_by, v.full_name AS verified_by_name,
         x.verified_at, x.created_at, x.updated_at, d.file_name, d.category, d.period, d.mime_type, d.file_path
    FROM document_extractions x JOIN documents d ON d.id = x.document_id LEFT JOIN users v ON v.id = x.verified_by`;

export const findByDocument = (documentId: number, db: Db = pool) => queryOne<ExtractionRow>(`${SELECT} WHERE x.document_id = ?`, [documentId], db);

/** Queues a document (or re-queues it, clearing what was read before). */
export async function queue(documentId: number, clientId: number, db: Db = pool) {
  await execute(
    `INSERT INTO document_extractions (document_id, client_id, status, next_check_at) VALUES (?, ?, 'queued', NOW())
     ON DUPLICATE KEY UPDATE status = 'queued', ocr_document_id = NULL, attempts = 0, next_check_at = NOW(), error_message = NULL,
       voucher_type = NULL, party_name = NULL, party_gstin = NULL, invoice_number = NULL, invoice_date = NULL, taxable_amount = NULL,
       gst_rate = NULL, gst_amount = NULL, total_amount = NULL, suggested_ledger = NULL, suggested_group = NULL, confidence = NULL,
       line_items = NULL, raw_draft = NULL, verified_by = NULL, verified_at = NULL`,
    [documentId, clientId],
    db,
  );
}

/** Rows the worker should act on now: queued ones to send, processing ones due for a status check. */
export const dueWork = (limit: number) =>
  query<ExtractionRow>(`${SELECT} WHERE x.status IN ('queued', 'processing') AND (x.next_check_at IS NULL OR x.next_check_at <= NOW()) ORDER BY x.next_check_at, x.id LIMIT ?`, [limit]);

export const markSent = (id: number, ocrId: string, firstCheckSeconds: number) =>
  execute(`UPDATE document_extractions SET status = 'processing', ocr_document_id = ?, attempts = 0, error_message = NULL, next_check_at = NOW() + INTERVAL ? SECOND WHERE id = ?`, [ocrId, firstCheckSeconds, id]);

export const retryLater = (id: number, seconds: number, error: string | null) =>
  execute(`UPDATE document_extractions SET attempts = attempts + 1, error_message = ?, next_check_at = NOW() + INTERVAL ? SECOND WHERE id = ?`, [error?.slice(0, 500) ?? null, seconds, id]);

export const markFailed = (id: number, error: string) =>
  execute(`UPDATE document_extractions SET status = 'failed', error_message = ?, next_check_at = NULL WHERE id = ?`, [error.slice(0, 500), id]);

export interface ExtractedFields {
  voucher_type: string | null;
  party_name: string | null;
  party_gstin: string | null;
  invoice_number: string | null;
  invoice_date: string | null;
  taxable_amount: number | null;
  gst_rate: number | null;
  gst_amount: number | null;
  total_amount: number | null;
  suggested_ledger: string | null;
  suggested_group: string | null;
  confidence: number | null;
  line_items: unknown[] | null;
}

export const markReady = (id: number, f: ExtractedFields, raw: unknown) =>
  execute(
    `UPDATE document_extractions SET status = 'ready', next_check_at = NULL, error_message = NULL, voucher_type = ?, party_name = ?, party_gstin = ?,
       invoice_number = ?, invoice_date = ?, taxable_amount = ?, gst_rate = ?, gst_amount = ?, total_amount = ?, suggested_ledger = ?,
       suggested_group = ?, confidence = ?, line_items = ?, raw_draft = ? WHERE id = ?`,
    [f.voucher_type, f.party_name, f.party_gstin, f.invoice_number, f.invoice_date, f.taxable_amount, f.gst_rate, f.gst_amount, f.total_amount,
      f.suggested_ledger, f.suggested_group, f.confidence, f.line_items ? JSON.stringify(f.line_items) : null, JSON.stringify(raw), id],
  );

/** A bookkeeper's corrections. Changing a verified invoice sends it back to "ready" to be verified again. */
export async function updateFields(id: number, fields: Record<string, Param>, db: Db = pool) {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  await execute(
    `UPDATE document_extractions SET ${keys.map((k) => `${k} = ?`).join(", ")}, status = IF(status = 'verified', 'ready', status), verified_by = NULL, verified_at = NULL WHERE id = ?`,
    [...keys.map((k) => fields[k]!), id],
    db,
  );
}

export const setVerified = (id: number, userId: number, db: Db) =>
  execute(`UPDATE document_extractions SET status = 'verified', verified_by = ?, verified_at = NOW() WHERE id = ?`, [userId, id], db);

export const setDiscarded = (id: number, db: Db) =>
  execute(`UPDATE document_extractions SET status = 'discarded', next_check_at = NULL, verified_by = NULL, verified_at = NULL WHERE id = ?`, [id], db);

/** Other invoices of the client with the same number, for the duplicate check. */
export const sameNumber = (clientId: number, invoiceNumber: string, exceptDocumentId: number) =>
  query<{ document_id: number; file_name: string; uploaded_at: string; status: string; party_name: string | null; party_gstin: string | null }>(
    `SELECT x.document_id, d.file_name, d.created_at AS uploaded_at, x.status, x.party_name, x.party_gstin FROM document_extractions x JOIN documents d ON d.id = x.document_id
      WHERE x.client_id = ? AND x.document_id <> ? AND x.status NOT IN ('discarded', 'failed', 'queued', 'processing')
        AND LOWER(REPLACE(REPLACE(x.invoice_number, ' ', ''), '-', '')) = LOWER(REPLACE(REPLACE(?, ' ', ''), '-', ''))`,
    [clientId, exceptDocumentId, invoiceNumber],
  );

export const clientGstin = async (clientId: number) => (await queryOne<{ gstin: string | null }>(`SELECT gstin FROM clients WHERE id = ?`, [clientId]))?.gstin ?? null;

/** One client's invoices for the review list and the export. Hidden folders are filtered by the caller's visibility SQL. */
export function listForClient(clientId: number, opts: { period?: string; status?: string; visibility: { sql: string; params: Param[] } }) {
  const where = ["x.client_id = ?", opts.visibility.sql];
  const params: Param[] = [clientId, ...opts.visibility.params];
  if (opts.period) (where.push("(d.period = ? OR DATE_FORMAT(x.invoice_date, '%Y-%m') = ?)"), params.push(opts.period, opts.period));
  if (opts.status) (where.push("x.status = ?"), params.push(opts.status));
  return query<ExtractionRow>(`${SELECT} WHERE ${where.join(" AND ")} ORDER BY FIELD(x.status, 'ready', 'failed', 'processing', 'queued', 'verified', 'discarded'), x.invoice_date DESC, x.id DESC`, params);
}
