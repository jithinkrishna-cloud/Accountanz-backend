import { describe, expect, it } from "vitest";
import { RULE_BY_CODE, type ComplianceProfile } from "./compliance.rules.js";

const profile: ComplianceProfile = {
  business_type: "private_limited", state: "Kerala", gstin_registered: true, gst_frequency: "monthly", tan_registered: true,
  pf_registered: true, esi_registered: false, pt_registered: true, tax_audit: false, annual_turnover: 5_00_00_000, agm_date: null,
};
const periods = (code: string, from: string, to: string, p: Partial<ComplianceProfile> = {}) => RULE_BY_CODE.get(code)!.periods(from, to, { ...profile, ...p });
const dues = (code: string, from: string, to: string, p: Partial<ComplianceProfile> = {}) => periods(code, from, to, p).map((x) => `${x.label}:${x.due}`);

describe("due dates", () => {
  it("monthly GST: GSTR-1 on the 11th and GSTR-3B on the 20th of the next month", () => {
    expect(dues("GSTR1", "2026-12-01", "2027-01-31")).toEqual(["2026-11:2026-12-11", "2026-12:2027-01-11"]);
    expect(dues("GSTR3B", "2026-12-01", "2026-12-31")).toEqual(["2026-11:2026-12-20"]);
  });

  it("TDS payment is due on the 7th, except March (30 April)", () => {
    expect(dues("TDS_PAY", "2027-04-01", "2027-05-31")).toEqual(["2027-03:2027-04-30", "2027-04:2027-05-07"]);
  });

  it("TDS returns follow the quarterly calendar, Q4 by 31 May", () => {
    expect(dues("TDS_RET", "2026-07-01", "2027-06-30")).toEqual([
      "FY2026-27 Q1:2026-07-31", "FY2026-27 Q2:2026-10-31", "FY2026-27 Q3:2027-01-31", "FY2026-27 Q4:2027-05-31",
    ]);
  });

  it("QRMP GSTR-3B is due on the 22nd in Kerala and the 24th elsewhere", () => {
    expect(dues("GSTR3B_Q", "2027-01-01", "2027-01-31", { gst_frequency: "qrmp" })).toEqual(["FY2026-27 Q3:2027-01-22"]);
    expect(dues("GSTR3B_Q", "2027-01-01", "2027-01-31", { gst_frequency: "qrmp", state: "Delhi" })).toEqual(["FY2026-27 Q3:2027-01-24"]);
  });

  it("PMT-06 covers only the first two months of each quarter", () => {
    expect(periods("GST_PMT", "2026-11-01", "2027-01-31").map((p) => p.label)).toEqual(["2026-10", "2026-11"]);
  });

  it("advance tax has four instalments", () => {
    expect(dues("ADV_TAX", "2026-06-01", "2027-03-31").map((d) => d.split(":")[1])).toEqual(["2026-06-15", "2026-09-15", "2026-12-15", "2027-03-15"]);
  });

  it("ITR: 31 Oct for companies, 31 Jul for others without audit", () => {
    expect(dues("ITR", "2027-07-01", "2027-10-31")).toEqual(["FY2026-27:2027-10-31"]);
    expect(dues("ITR", "2027-07-01", "2027-10-31", { business_type: "partnership" })).toEqual(["FY2026-27:2027-07-31"]);
  });

  it("AOC-4 and MGT-7 follow the AGM date when recorded", () => {
    expect(dues("AOC4", "2027-01-01", "2027-12-31")).toEqual(["FY2026-27:2027-10-30"]);
    expect(dues("MGT7", "2027-01-01", "2027-12-31", { agm_date: "2026-08-20" })).toEqual(["FY2026-27:2027-10-19"]);
  });

  it("Kerala professional tax is half-yearly", () => {
    expect(dues("PT", "2026-08-01", "2027-02-28")).toEqual(["FY2026-27 H1:2026-08-31", "FY2026-27 H2:2027-02-28"]);
  });
});

describe("applicability", () => {
  const applies = (code: string, p: Partial<ComplianceProfile> = {}) => RULE_BY_CODE.get(code)!.applies({ ...profile, ...p }).applies;

  it("follows registrations and filing frequency", () => {
    expect(applies("GSTR1")).toBe(true);
    expect(applies("GSTR1", { gst_frequency: "qrmp" })).toBe(false);
    expect(applies("GSTR1_Q", { gst_frequency: "qrmp" })).toBe(true);
    expect(applies("GSTR3B", { gstin_registered: false })).toBe(false);
    expect(applies("TDS_PAY", { tan_registered: false })).toBe(false);
    expect(applies("ESI")).toBe(false);
  });

  it("tracks professional tax only for supported states, ROC forms only for companies/LLPs", () => {
    expect(applies("PT")).toBe(true);
    expect(applies("PT", { state: "Karnataka" })).toBe(false);
    expect(applies("AOC4", { business_type: "llp" })).toBe(false);
    expect(applies("LLP11", { business_type: "llp" })).toBe(true);
    expect(applies("GSTR9", { annual_turnover: 1_00_00_000 })).toBe(false);
  });
});
