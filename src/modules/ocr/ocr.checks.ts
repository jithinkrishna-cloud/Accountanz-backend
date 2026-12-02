/**
 * Checks on extracted invoice data, so a bookkeeper knows where to look before verifying.
 * "error" blocks verification (fix or discard first); "warning" and "info" are for attention only.
 */
export type CheckLevel = "error" | "warning" | "info";
export interface Check {
  level: CheckLevel;
  field: string | null;
  message: string;
}

export interface CheckInput {
  category: string;
  period: string | null;
  party_name: string | null;
  party_gstin: string | null;
  invoice_number: string | null;
  invoice_date: string | null;
  taxable_amount: number | null;
  gst_rate: number | null;
  gst_amount: number | null;
  total_amount: number | null;
  confidence: number | null;
}

export interface CheckContext {
  /** The client's own GSTIN, to catch its sales invoices filed as purchase bills. */
  clientGstin: string | null;
  /** The document being checked: the copy uploaded first counts as the original. */
  documentId: number;
  /** Other invoices of this client with the same number (not discarded). uploaded_at is "YYYY-MM-DD HH:MM:SS". */
  duplicates: { document_id: number; file_name: string; uploaded_at: string; status: string; party_name: string | null; party_gstin: string | null }[];
  today: string;
}

/** Common GST rates (incl. the 2025 40% slab and the small compensation / precious-metal rates). */
export const GST_RATES = [0, 0.1, 0.25, 1, 1.5, 3, 5, 6, 12, 18, 28, 40];
const GSTIN_RE = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const norm = (s: string | null) => (s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
/** "2026-12-02 10:35:00" -> "02-12-2026 10:35" (the app's date style). */
const uploaded = (s: string) => `${s.slice(8, 10)}-${s.slice(5, 7)}-${s.slice(0, 4)} ${s.slice(11, 16)}`.trim();
const money = (n: number) => `₹${n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function checkExtraction(x: CheckInput, ctx: CheckContext): Check[] {
  const out: Check[] = [];
  const add = (level: CheckLevel, field: string | null, message: string) => out.push({ level, field, message });

  if (!x.party_name) add("error", "party_name", x.category === "sales_invoice" ? "Customer name is missing" : "Supplier name is missing");
  if (!x.invoice_number) add("error", "invoice_number", "Invoice number is missing");
  if (!x.invoice_date) add("error", "invoice_date", "Invoice date is missing");
  if (x.total_amount == null) add("error", "total_amount", "Total amount is missing");

  // Same number from the same party (by GSTIN when both have one, else by name) is almost certainly the same bill.
  // Only one copy is blocked, so the pair never deadlocks: the later upload, unless the other is the one already verified.
  for (const d of ctx.duplicates) {
    const sameParty = x.party_gstin && d.party_gstin ? x.party_gstin === d.party_gstin : norm(d.party_name) === norm(x.party_name);
    if (!sameParty) continue;
    const other = `"${d.file_name}" (uploaded ${uploaded(d.uploaded_at)}${d.status === "verified" ? ", verified" : ""})`;
    if (d.status === "verified" || d.document_id < ctx.documentId) add("error", "invoice_number", `Possible duplicate of ${other}. Mark this copy "Not an invoice" if it's the same bill.`);
    else add("warning", "invoice_number", `A later upload, ${other}, has the same invoice number and party. That copy is the one held back as a duplicate.`);
  }

  if (x.taxable_amount != null && x.gst_amount != null && x.total_amount != null) {
    const sum = x.taxable_amount + x.gst_amount;
    if (Math.abs(sum - x.total_amount) > 1) add("warning", "total_amount", `Taxable + GST is ${money(sum)} but the total is ${money(x.total_amount)} (other charges or round-off?)`);
  }
  if (x.gst_rate != null && !GST_RATES.includes(x.gst_rate)) add("warning", "gst_rate", `${x.gst_rate}% isn't a usual GST rate`);
  if (x.gst_rate != null && x.taxable_amount != null && x.gst_amount != null && GST_RATES.includes(x.gst_rate)) {
    const expected = (x.taxable_amount * x.gst_rate) / 100;
    if (Math.abs(expected - x.gst_amount) > Math.max(1, expected * 0.01)) add("warning", "gst_amount", `GST at ${x.gst_rate}% on ${money(x.taxable_amount)} would be ${money(expected)}`);
  }

  if (x.party_gstin && !GSTIN_RE.test(x.party_gstin)) add("warning", "party_gstin", "GSTIN doesn't look valid");
  if (x.category === "purchase_bill" && x.party_gstin && ctx.clientGstin && x.party_gstin === ctx.clientGstin) {
    add("warning", "party_gstin", "The supplier GSTIN is the client's own: this may be a sales invoice");
  }
  if (x.category === "purchase_bill" && !x.party_gstin && (x.gst_amount ?? 0) > 0) add("info", "party_gstin", "No supplier GSTIN read: input tax credit needs it");

  if (x.invoice_date && x.invoice_date > ctx.today) add("warning", "invoice_date", "Invoice date is in the future");
  if (x.invoice_date && x.period && x.invoice_date.slice(0, 7) !== x.period) add("info", "invoice_date", "Dated in a different month from the document's period");
  if (x.confidence != null && x.confidence < 80) add("info", null, "Low reading confidence: check every field against the file");

  return out;
}
