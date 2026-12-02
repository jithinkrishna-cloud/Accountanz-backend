import { buffer } from "node:stream/consumers";
import { withTransaction, type Param } from "../../database/connection.js";
import type { AuthUser } from "../../types/auth.types.js";
import { AppError } from "../../utils/app-error.js";
import { openFile } from "../../utils/file-storage.js";
import { logger } from "../../utils/logger.js";
import { requireClientAccess } from "../access/client-access.js";
import { recordAudit } from "../audit/audit.service.js";
import { canSeeDocument, documentVisibility } from "../document-folders/document-folder.service.js";
import * as docRepo from "../documents/document.repository.js";
import { checkExtraction } from "./ocr.checks.js";
import { ocrConfigured, ocrDraft, ocrStatus, uploadToOcr, OcrError, type OcrDraft } from "./ocr.client.js";
import * as repo from "./ocr.repository.js";
import type { ExtractionUpdateInput } from "./ocr.validation.js";

/**
 * Invoice reading. Purchase bills and sales invoices (PDF or image) are sent to the OCR service as soon as they're
 * uploaded, by the client or by staff. A background worker sends queued files and checks on the ones being read; when
 * the data is in, a bookkeeper checks it next to the file, corrects it and verifies it. Verified invoices export as CSV
 * for entering in JournL.
 */

/** Read automatically on upload. Others can still be read on request ("Read invoice"). */
export const AUTO_CATEGORIES = ["purchase_bill", "sales_invoice"];
const READABLE = /^(application\/pdf|image\/(png|jpe?g|webp))$/i;

const FIRST_CHECK_SECONDS = 20;
const CHECK_EVERY_SECONDS = 10;
const MAX_CHECKS = 60; // ~10 minutes of reading before giving up
const MAX_SENDS = 3;

/** After a document is saved: queue it if it's an invoice we can read. Never throws (uploads must not fail on OCR). */
export async function queueOnUpload(doc: { id: number; client_id: number; category: string; mime_type: string | null }) {
  try {
    if (!ocrConfigured() || !AUTO_CATEGORIES.includes(doc.category) || !READABLE.test(doc.mime_type ?? "")) return;
    await repo.queue(doc.id, doc.client_id);
    kickWorker();
  } catch (err) {
    logger.error({ err, documentId: doc.id }, "Couldn't queue document for OCR");
  }
}

// ── Worker ──

let running = false;
let timer: NodeJS.Timeout | null = null;

/** One pass: send what's queued, check on what's being read. Safe to call often; passes never overlap. */
export async function processDue() {
  if (running || !ocrConfigured()) return;
  running = true;
  try {
    for (const row of await repo.dueWork(10)) {
      if (row.status === "queued") await send(row);
      else await check(row);
    }
  } catch (err) {
    logger.error({ err }, "OCR worker pass failed");
  } finally {
    running = false;
  }
}

/** Runs a pass soon (after an upload) without waiting for the next tick. */
export function kickWorker() {
  setTimeout(() => void processDue(), 500).unref();
}

export function startOcrWorker() {
  if (timer || !ocrConfigured()) return;
  timer = setInterval(() => void processDue(), CHECK_EVERY_SECONDS * 1000);
  timer.unref();
  kickWorker();
  logger.info("OCR worker started");
}

export function stopOcrWorker() {
  if (timer) clearInterval(timer);
  timer = null;
}

async function send(row: repo.ExtractionRow) {
  try {
    const file = await openFile(row.file_path);
    const ocrId = await uploadToOcr(await buffer(file.stream), row.file_name, row.mime_type ?? file.contentType);
    await repo.markSent(row.id, ocrId, FIRST_CHECK_SECONDS);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Couldn't send the file";
    // A 4xx (bad file, unsupported type) won't get better by retrying.
    if (row.attempts + 1 >= MAX_SENDS || (err instanceof OcrError && err.status >= 400 && err.status < 500)) await repo.markFailed(row.id, `Couldn't send the file: ${message}`);
    else await repo.retryLater(row.id, 30 * (row.attempts + 1), message);
  }
}

const STILL_WORKING = new Set(["PENDING", "QUEUED", "UPLOADED", "PROCESSING", "IN_PROGRESS"]);
const FAILED = new Set(["FAILED", "ERROR", "REJECTED"]);

async function check(row: repo.ExtractionRow) {
  if (!row.ocr_document_id) return repo.markFailed(row.id, "Lost track of the file at the OCR service");
  try {
    const s = await ocrStatus(row.ocr_document_id);
    const status = s.processing_status?.toUpperCase() ?? "";
    if (FAILED.has(status)) return repo.markFailed(row.id, s.error_message || "The OCR service couldn't read this file");
    if (STILL_WORKING.has(status)) return tooLong(row) ? repo.markFailed(row.id, "Reading took too long") : repo.retryLater(row.id, CHECK_EVERY_SECONDS, null);
    // Read (REVIEW_PENDING and later): fetch the draft. It can lag the status by a moment.
    try {
      const draft = await ocrDraft(row.ocr_document_id);
      await repo.markReady(row.id, fromDraft(draft), draft);
    } catch (err) {
      if (err instanceof OcrError && err.status === 404 && !tooLong(row)) return repo.retryLater(row.id, CHECK_EVERY_SECONDS, null);
      throw err;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : "Status check failed";
    if (tooLong(row)) await repo.markFailed(row.id, message);
    else await repo.retryLater(row.id, CHECK_EVERY_SECONDS * 3, message); // service hiccup: back off a little
  }
}

const tooLong = (row: repo.ExtractionRow) => row.attempts + 1 >= MAX_CHECKS;

const num = (v: string | number | null | undefined) => {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const text = (v: string | null | undefined, max: number) => (v && v.trim() ? v.trim().slice(0, max) : null);

/** Maps the service's draft onto our columns. Confidence: the service reports 0-1; we store 0-100. */
export function fromDraft(d: OcrDraft): repo.ExtractedFields {
  const score = num(d.confidence_score);
  const gstin = text(d.raw_ai_response?.party_gstin, 15)?.toUpperCase() ?? null;
  return {
    voucher_type: text(d.voucher_type, 60),
    party_name: text(d.party_name, 200),
    party_gstin: gstin,
    invoice_number: text(d.invoice_number, 80),
    invoice_date: d.invoice_date && /^\d{4}-\d{2}-\d{2}/.test(d.invoice_date) ? d.invoice_date.slice(0, 10) : null,
    taxable_amount: num(d.amount),
    gst_rate: num(d.gst_rate),
    gst_amount: num(d.gst_amount),
    total_amount: num(d.total_amount),
    suggested_ledger: text(d.predicted_ledger, 150),
    suggested_group: text(d.predicted_group, 150),
    confidence: score == null ? null : Math.round((score <= 1 ? score * 100 : score) * 100) / 100,
    line_items: Array.isArray(d.raw_ai_response?.line_items) ? d.raw_ai_response.line_items : null,
  };
}

// ── For staff ──

async function requireDocument(actor: AuthUser, documentId: number) {
  const doc = await docRepo.findDocument(documentId);
  if (!doc) throw AppError.notFound("Document");
  await requireClientAccess(actor, doc.client_id, "Document");
  if (!(await canSeeDocument(actor, doc))) throw AppError.notFound("Document");
  return doc;
}

const n = (v: string | null) => (v == null ? null : Number(v));
const today = () => new Date().toISOString().slice(0, 10);

/** What staff see: the fields as numbers, plus the checks. The storage key and raw draft stay on the server. */
async function toView(row: repo.ExtractionRow) {
  const { file_path: _key, ...rest } = row;
  const fields = {
    ...rest,
    taxable_amount: n(row.taxable_amount),
    gst_rate: n(row.gst_rate),
    gst_amount: n(row.gst_amount),
    total_amount: n(row.total_amount),
    confidence: n(row.confidence),
  };
  const hasData = row.status === "ready" || row.status === "verified";
  const checks = hasData
    ? checkExtraction(fields, {
        clientGstin: await repo.clientGstin(row.client_id),
        documentId: row.document_id,
        duplicates: row.invoice_number ? await repo.sameNumber(row.client_id, row.invoice_number, row.document_id) : [],
        today: today(),
      })
    : [];
  return { ...fields, checks };
}

export async function getExtraction(actor: AuthUser, documentId: number) {
  await requireDocument(actor, documentId);
  const row = await repo.findByDocument(documentId);
  return { configured: ocrConfigured(), extraction: row ? await toView(row) : null };
}

/** Reads (or re-reads) a document: any category, e.g. a receipt, or after a failure. Clears earlier data. */
export async function readDocument(actor: AuthUser, documentId: number) {
  const doc = await requireDocument(actor, documentId);
  if (!ocrConfigured()) throw AppError.conflict("Invoice reading isn't set up on this server");
  if (!READABLE.test(doc.mime_type ?? "")) throw AppError.conflict("Only PDFs and images (PNG, JPG, WebP) can be read");
  await repo.queue(doc.id, doc.client_id);
  await recordAudit(actor, { action: "Invoice reading requested", entityType: "Document", entityId: doc.id, clientId: doc.client_id, details: doc.file_name });
  kickWorker();
  return getExtraction(actor, documentId);
}

async function requireExtraction(actor: AuthUser, documentId: number) {
  const doc = await requireDocument(actor, documentId);
  const row = await repo.findByDocument(documentId);
  if (!row) throw AppError.notFound("Invoice data");
  return { doc, row };
}

export async function updateExtraction(actor: AuthUser, documentId: number, input: ExtractionUpdateInput) {
  const { doc, row } = await requireExtraction(actor, documentId);
  if (row.status !== "ready" && row.status !== "verified") throw AppError.conflict("This invoice hasn't been read yet");
  await repo.updateFields(row.id, input as Record<string, Param>);
  await recordAudit(actor, { action: "Invoice data corrected", entityType: "Document", entityId: doc.id, clientId: doc.client_id, details: `${doc.file_name}: ${Object.keys(input).join(", ")}` });
  return getExtraction(actor, documentId);
}

export async function verifyExtraction(actor: AuthUser, documentId: number) {
  const { doc, row } = await requireExtraction(actor, documentId);
  if (row.status !== "ready") throw AppError.conflict(row.status === "verified" ? "Already verified" : "This invoice hasn't been read yet");
  const blocking = (await toView(row)).checks.filter((c) => c.level === "error");
  if (blocking.length) {
    throw new AppError("VALIDATION_ERROR", `Fix these first: ${blocking.map((c) => c.message).join("; ")}`, {
      fieldErrors: Object.fromEntries(blocking.filter((c) => c.field).map((c) => [c.field!, [c.message]])),
    });
  }
  await withTransaction(async (conn) => {
    await repo.setVerified(row.id, actor.id, conn);
    // A verified invoice means the document itself has been looked at.
    if (doc.status === "new") await docRepo.setDocumentStatus(doc.id, "reviewed", actor.id, conn);
    await recordAudit(actor, { action: "Invoice data verified", entityType: "Document", entityId: doc.id, clientId: doc.client_id, details: doc.file_name }, conn);
  });
  return getExtraction(actor, documentId);
}

export async function discardExtraction(actor: AuthUser, documentId: number) {
  const { doc, row } = await requireExtraction(actor, documentId);
  await withTransaction(async (conn) => {
    await repo.setDiscarded(row.id, conn);
    // "Not an invoice" is also a decision about the document: the client sees it as reviewed, not still "new".
    if (doc.status === "new") await docRepo.setDocumentStatus(doc.id, "reviewed", actor.id, conn);
    await recordAudit(actor, { action: "Invoice data discarded", entityType: "Document", entityId: doc.id, clientId: doc.client_id, details: doc.file_name }, conn);
  });
  return getExtraction(actor, documentId);
}

/** The review list for one client (optionally one month / one status), with each invoice's checks. */
export async function listExtractions(actor: AuthUser, q: { client_id: number; period?: string; status?: string }) {
  await requireClientAccess(actor, q.client_id);
  const rows = await repo.listForClient(q.client_id, { period: q.period, status: q.status, visibility: documentVisibility(actor, "d") });
  return { configured: ocrConfigured(), items: await Promise.all(rows.map(toView)) };
}

const CSV_COLUMNS = [
  ["Document", "file_name"], ["Voucher type", "voucher_type"], ["Party", "party_name"], ["Party GSTIN", "party_gstin"],
  ["Invoice no", "invoice_number"], ["Invoice date", "invoice_date"], ["Taxable value", "taxable_amount"], ["GST rate %", "gst_rate"],
  ["GST amount", "gst_amount"], ["Total", "total_amount"], ["Ledger", "suggested_ledger"], ["Group", "suggested_group"],
  ["Verified by", "verified_by_name"], ["Verified at", "verified_at"],
] as const;

const cell = (v: unknown) => {
  const s = v == null ? "" : String(v);
  // Quote when needed; neutralise spreadsheet formulas.
  const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/** Verified invoices of one client as CSV, for entering in JournL. */
export async function exportVerified(actor: AuthUser, q: { client_id: number; period?: string }) {
  await requireClientAccess(actor, q.client_id);
  const rows = await repo.listForClient(q.client_id, { period: q.period, status: "verified", visibility: documentVisibility(actor, "d") });
  const lines = [CSV_COLUMNS.map(([h]) => h).join(","), ...rows.map((r) => CSV_COLUMNS.map(([, k]) => cell(r[k])).join(","))];
  await recordAudit(actor, { action: "Invoice data exported", entityType: "Client", entityId: q.client_id, clientId: q.client_id, details: `${rows.length} invoice(s)${q.period ? ` for ${q.period}` : ""}` });
  return { csv: `﻿${lines.join("\r\n")}\r\n`, count: rows.length };
}
