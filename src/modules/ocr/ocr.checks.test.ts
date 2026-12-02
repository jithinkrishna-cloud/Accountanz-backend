import { describe, expect, it } from "vitest";
import { checkExtraction, type CheckContext, type CheckInput } from "./ocr.checks.js";
import { fromDraft } from "./ocr.service.js";

const base: CheckInput = {
  category: "purchase_bill",
  period: "2026-11",
  party_name: "Demo Supplies Pvt Ltd",
  party_gstin: "29AAACD1234E1Z5",
  invoice_number: "DS-1042",
  invoice_date: "2026-11-15",
  taxable_amount: 5500,
  gst_rate: 18,
  gst_amount: 990,
  total_amount: 6490,
  confidence: 95,
};
const ctx: CheckContext = { clientGstin: "32ABCDE1234F1Z5", documentId: 10, duplicates: [], today: "2026-11-30" };
const run = (over: Partial<CheckInput> = {}, c: Partial<CheckContext> = {}) => checkExtraction({ ...base, ...over }, { ...ctx, ...c });

describe("checkExtraction", () => {
  it("passes a clean invoice", () => {
    expect(run()).toEqual([]);
  });

  it("blocks on missing essentials", () => {
    const checks = run({ invoice_number: null, total_amount: null });
    expect(checks.filter((c) => c.level === "error").map((c) => c.field)).toEqual(["invoice_number", "total_amount"]);
  });

  it("flags a duplicate from the same supplier, not from another one", () => {
    const dup = { document_id: 9, file_name: "bill.pdf", uploaded_at: "2026-11-30 10:05:00", status: "ready", party_name: "Demo Supplies", party_gstin: "29AAACD1234E1Z5" };
    expect(run({}, { duplicates: [dup] }).some((c) => c.level === "error" && c.message.includes("duplicate"))).toBe(true);
    expect(run({}, { duplicates: [{ ...dup, party_gstin: "27AAACX9999E1Z1" }] })).toEqual([]);
  });

  it("blocks only the later copy of a duplicate pair, so one can always be verified", () => {
    const earlier = { document_id: 9, file_name: "bill.pdf", uploaded_at: "2026-11-30 10:05:00", status: "ready", party_name: "Demo Supplies", party_gstin: "29AAACD1234E1Z5" };
    const later = { ...earlier, document_id: 11, uploaded_at: "2026-12-02 09:40:00" };
    // This copy (id 10) is the later one against id 9: blocked, and the message says when the other was uploaded.
    const blocked = run({}, { duplicates: [earlier] });
    expect(blocked).toEqual([expect.objectContaining({ level: "error", field: "invoice_number" })]);
    expect(blocked[0].message).toContain("uploaded 30-11-2026 10:05");
    // Against a later upload (id 11) this copy is the original: a warning only.
    expect(run({}, { duplicates: [later] })).toEqual([expect.objectContaining({ level: "warning", field: "invoice_number" })]);
    // A verified copy always blocks, whichever was uploaded first.
    expect(run({}, { duplicates: [{ ...later, status: "verified" }] })).toEqual([expect.objectContaining({ level: "error" })]);
  });

  it("warns when the amounts don't add up or GST is off", () => {
    expect(run({ total_amount: 7000 }).map((c) => c.field)).toContain("total_amount");
    expect(run({ gst_amount: 500, total_amount: 6000 }).map((c) => c.field)).toContain("gst_amount");
    expect(run({ gst_rate: 17 }).map((c) => c.field)).toContain("gst_rate");
  });

  it("catches the client's own GSTIN on a purchase bill and a future date", () => {
    const checks = run({ party_gstin: "32ABCDE1234F1Z5", invoice_date: "2026-12-05" });
    expect(checks.map((c) => c.field)).toEqual(expect.arrayContaining(["party_gstin", "invoice_date"]));
  });
});

describe("fromDraft", () => {
  it("maps the service's draft (strings, 0-1 confidence) onto our fields", () => {
    const f = fromDraft({
      voucher_type: "Purchase Invoice", party_name: " Demo Supplies Pvt Ltd ", invoice_number: "DS-1042", invoice_date: "2026-11-15",
      amount: "5500.00", gst_amount: "990.00", gst_rate: "18.00", total_amount: "6490.00", predicted_ledger: "Office Stationery",
      predicted_group: "Indirect Expenses", predicted_confidence: 97.3, confidence_score: "0.95",
      raw_ai_response: { party_gstin: "", line_items: [{ description: "Toner", quantity: 2, rate: 1500, amount: 3000 }] },
    });
    expect(f).toMatchObject({ party_name: "Demo Supplies Pvt Ltd", party_gstin: null, taxable_amount: 5500, gst_rate: 18, total_amount: 6490, confidence: 95 });
    expect(f.line_items).toHaveLength(1);
  });
});
