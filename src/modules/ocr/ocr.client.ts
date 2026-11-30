import { env } from "../../config/env.js";

/**
 * The OCR service (OCR_BASE_URL, authenticated with X-API-Key). Three calls:
 *   POST /documents/upload            multipart "file"        -> { documentId, status: "PENDING" }
 *   GET  /documents/:id/status                                 -> { processing_status: PENDING | PROCESSING | REVIEW_PENDING | FAILED ..., error_message }
 *   GET  /drafts/by-document/:id                               -> the extracted invoice ("Draft not found" until it's ready)
 * Every response is { success, data } or { success: false, message }.
 */

export const ocrConfigured = () => !!(env.OCR_BASE_URL && env.OCR_API_KEY);

export class OcrError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  if (!ocrConfigured()) throw new OcrError("OCR isn't configured", 0);
  const res = await fetch(`${env.OCR_BASE_URL!.replace(/\/+$/, "")}${path}`, {
    ...init,
    headers: { "X-API-Key": env.OCR_API_KEY!, Accept: "application/json", ...init.headers },
    signal: AbortSignal.timeout(60_000),
  });
  const body = (await res.json().catch(() => null)) as { success?: boolean; data?: T; message?: string } | null;
  if (!res.ok || !body?.success) throw new OcrError(body?.message ?? `OCR service answered ${res.status}`, res.status);
  return body.data as T;
}

export async function uploadToOcr(file: Buffer, name: string, mime: string) {
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(file)], { type: mime }), name);
  const data = await call<{ documentId: string; status: string }>("/documents/upload", { method: "POST", body: form });
  return data.documentId;
}

export interface OcrStatus {
  processing_status: string;
  error_message: string | null;
}
export const ocrStatus = (ocrId: string) => call<OcrStatus>(`/documents/${encodeURIComponent(ocrId)}/status`);

/** The fields Accountanz uses from a draft (the service sends more, e.g. its own JournL posting state). */
export interface OcrDraft {
  voucher_type: string | null;
  party_name: string | null;
  invoice_number: string | null;
  invoice_date: string | null;
  amount: string | number | null;
  gst_amount: string | number | null;
  gst_rate: string | number | null;
  total_amount: string | number | null;
  predicted_ledger: string | null;
  predicted_group: string | null;
  predicted_confidence: number | null;
  confidence_score: string | number | null;
  raw_ai_response?: { party_gstin?: string; line_items?: { description?: string; quantity?: number; rate?: number; amount?: number }[] } | null;
}
export const ocrDraft = (ocrId: string) => call<OcrDraft>(`/drafts/by-document/${encodeURIComponent(ocrId)}`);
