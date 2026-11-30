/**
 * The statutory filings Accountanz tracks, when each one applies and when it is due. Pure functions (no database),
 * so the date logic is unit-tested. Default due dates are for FY 2026-27; the government often extends them, so a
 * single filing's due date can be changed (with a reason) and that is kept.
 *
 * Dates are plain "YYYY-MM-DD" strings throughout; months are 1-12. The Indian financial year runs April to March.
 */

export type Authority = "gst" | "tds" | "payroll" | "income_tax" | "roc" | "state";
export type TeamRole = "bookkeeper" | "finance_manager";

/** What we know about a client that decides which filings apply. */
export interface ComplianceProfile {
  business_type: string | null;
  state: string | null;
  gstin_registered: boolean;
  gst_frequency: "monthly" | "qrmp";
  tan_registered: boolean;
  pf_registered: boolean;
  esi_registered: boolean;
  pt_registered: boolean;
  tax_audit: boolean;
  annual_turnover: number | null;
  agm_date: string | null;
}

export interface Period {
  label: string;
  start: string;
  end: string;
  due: string;
}

export interface Rule {
  code: string;
  name: string;
  authority: Authority;
  /** Plain-language explanation shown to staff and clients. */
  description: string;
  /** Service (by code) whose engagement means our team files it; null = client files it unless set per client. */
  service: string | null;
  defaultRole: TeamRole;
  /** Whether it applies, and why (shown next to the switch). */
  applies: (p: ComplianceProfile) => { applies: boolean; reason: string };
  /** Periods whose due date falls between from and to (inclusive). */
  periods: (from: string, to: string, p: ComplianceProfile) => Period[];
}

// ── Date helpers ──

const pad = (n: number) => String(n).padStart(2, "0");
export const ymd = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;
const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
/** y/m shifted by n months. */
const addMonths = (y: number, m: number, n: number) => {
  const i = y * 12 + (m - 1) + n;
  return { y: Math.floor(i / 12), m: (i % 12) + 1 };
};
export const addDays = (date: string, n: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const between = (d: string, from: string, to: string) => d >= from && d <= to;
/** Financial year that starts in April of `startYear`: "FY2026-27". */
export const fyLabel = (startYear: number) => `FY${startYear}-${pad((startYear + 1) % 100)}`;
/** FY start years whose dates could fall in the window (with a year of slack on both sides). */
const fyYears = (from: string, to: string) => {
  const out: number[] = [];
  for (let y = Number(from.slice(0, 4)) - 2; y <= Number(to.slice(0, 4)) + 1; y++) out.push(y);
  return out;
};

/** Monthly filings for a calendar month, due on `dueDay` of the following month. */
function monthly(from: string, to: string, dueOf: (y: number, m: number) => string, onlyMonths?: (m: number) => boolean): Period[] {
  const out: Period[] = [];
  // Months whose due date could be in the window: from two months before `from` to the month of `to`.
  let { y, m } = addMonths(Number(from.slice(0, 4)), Number(from.slice(5, 7)), -2);
  const endY = Number(to.slice(0, 4));
  const endM = Number(to.slice(5, 7));
  while (y * 12 + m <= endY * 12 + endM) {
    if (!onlyMonths || onlyMonths(m)) {
      const due = dueOf(y, m);
      if (between(due, from, to)) out.push({ label: `${y}-${pad(m)}`, start: ymd(y, m, 1), end: ymd(y, m, lastDay(y, m)), due });
    }
    ({ y, m } = addMonths(y, m, 1));
  }
  return out;
}
const nextMonthDay = (day: number) => (y: number, m: number) => {
  const n = addMonths(y, m, 1);
  return ymd(n.y, n.m, Math.min(day, lastDay(n.y, n.m)));
};

/** FY quarters (Q1 Apr-Jun ... Q4 Jan-Mar), due as computed from the quarter's last month. */
function quarterly(from: string, to: string, dueOf: (q: number, endY: number, endM: number, fy: number) => string): Period[] {
  const out: Period[] = [];
  for (const fy of fyYears(from, to)) {
    for (let q = 1; q <= 4; q++) {
      const start = addMonths(fy, 4, (q - 1) * 3);
      const end = addMonths(fy, 4, q * 3 - 1);
      const due = dueOf(q, end.y, end.m, fy);
      if (between(due, from, to)) out.push({ label: `${fyLabel(fy)} Q${q}`, start: ymd(start.y, start.m, 1), end: ymd(end.y, end.m, lastDay(end.y, end.m)), due });
    }
  }
  return out;
}

/** Yearly filings for a financial year, due as computed from the FY start year. */
function annual(from: string, to: string, dueOf: (fy: number) => string): Period[] {
  return fyYears(from, to)
    .map((fy) => ({ label: fyLabel(fy), start: ymd(fy, 4, 1), end: ymd(fy + 1, 3, 31), due: dueOf(fy) }))
    .filter((p) => between(p.due, from, to));
}

// ── Applicability helpers ──

const COMPANY_TYPES = ["private_limited", "public_limited", "opc"];
const isCompany = (p: ComplianceProfile) => COMPANY_TYPES.includes(p.business_type ?? "");
const isLlp = (p: ComplianceProfile) => p.business_type === "llp";
const yes = (reason: string) => ({ applies: true, reason });
const no = (reason: string) => ({ applies: false, reason });

/** States whose QRMP GSTR-3B is due on the 22nd; the rest file by the 24th. */
const GST_22ND_STATES = [
  "Chhattisgarh", "Madhya Pradesh", "Gujarat", "Maharashtra", "Karnataka", "Goa", "Kerala", "Tamil Nadu", "Telangana",
  "Andhra Pradesh", "Dadra and Nagar Haveli and Daman and Diu", "Puducherry", "Andaman and Nicobar Islands", "Lakshadweep",
];
/** States whose professional tax rules we track. */
export const PT_STATES = ["Kerala"];

const gst = (p: ComplianceProfile, freq: "monthly" | "qrmp") =>
  !p.gstin_registered ? no("No GST registration") : p.gst_frequency !== freq ? no(freq === "monthly" ? "Files quarterly (QRMP)" : "Files monthly") : yes(freq === "monthly" ? "GST registered · monthly filer" : "GST registered · QRMP filer");

/** The AGM for the year ending March `fy + 1`: the recorded AGM's day and month that year, else 30 Sep. */
const agmFor = (p: ComplianceProfile, fy: number) => (p.agm_date ? ymd(fy + 1, Number(p.agm_date.slice(5, 7)), Number(p.agm_date.slice(8, 10))) : ymd(fy + 1, 9, 30));

export const RULES: Rule[] = [
  {
    code: "GSTR1", name: "GSTR-1", authority: "gst", service: "GST-R", defaultRole: "bookkeeper",
    description: "Monthly return of sales (outward supplies).",
    applies: (p) => gst(p, "monthly"),
    periods: (f, t) => monthly(f, t, nextMonthDay(11)),
  },
  {
    code: "GSTR3B", name: "GSTR-3B", authority: "gst", service: "GST-R", defaultRole: "bookkeeper",
    description: "Monthly summary return; GST for the month is paid with it.",
    applies: (p) => gst(p, "monthly"),
    periods: (f, t) => monthly(f, t, nextMonthDay(20)),
  },
  {
    code: "GSTR1_Q", name: "GSTR-1 (QRMP)", authority: "gst", service: "GST-R", defaultRole: "bookkeeper",
    description: "Quarterly return of sales under the QRMP scheme.",
    applies: (p) => gst(p, "qrmp"),
    periods: (f, t) => quarterly(f, t, (_q, y, m) => nextMonthDay(13)(y, m)),
  },
  {
    code: "GSTR3B_Q", name: "GSTR-3B (QRMP)", authority: "gst", service: "GST-R", defaultRole: "bookkeeper",
    description: "Quarterly summary return under QRMP (22nd or 24th, by state).",
    applies: (p) => gst(p, "qrmp"),
    periods: (f, t, p) => quarterly(f, t, (_q, y, m) => nextMonthDay(GST_22ND_STATES.includes(p.state ?? "") ? 22 : 24)(y, m)),
  },
  {
    code: "GST_PMT", name: "GST payment (PMT-06)", authority: "gst", service: "GST-R", defaultRole: "bookkeeper",
    description: "Monthly GST payment for the first two months of each quarter under QRMP.",
    applies: (p) => gst(p, "qrmp"),
    // First two months of each FY quarter: Apr, May, Jul, Aug, Oct, Nov, Jan, Feb.
    periods: (f, t) => monthly(f, t, nextMonthDay(25), (m) => m % 3 !== 0),
  },
  {
    code: "GSTR9", name: "GSTR-9 annual return", authority: "gst", service: "GST-R", defaultRole: "finance_manager",
    description: "Annual GST return (mandatory above ₹2 crore turnover).",
    applies: (p) => (!p.gstin_registered ? no("No GST registration") : (p.annual_turnover ?? 0) > 2_00_00_000 ? yes("Turnover above ₹2 crore") : no("Turnover ₹2 crore or less (optional)")),
    periods: (f, t) => annual(f, t, (fy) => ymd(fy + 1, 12, 31)),
  },
  {
    code: "TDS_PAY", name: "TDS payment", authority: "tds", service: "BK-M", defaultRole: "bookkeeper",
    description: "Tax deducted at source during the month, paid by challan.",
    applies: (p) => (p.tan_registered ? yes("TAN registered") : no("No TAN")),
    // 7th of next month; tax deducted in March is due by 30 April.
    periods: (f, t) => monthly(f, t, (y, m) => (m === 3 ? ymd(y, 4, 30) : nextMonthDay(7)(y, m))),
  },
  {
    code: "TDS_RET", name: "TDS returns (24Q/26Q)", authority: "tds", service: "BK-M", defaultRole: "finance_manager",
    description: "Quarterly TDS statements for salaries and other payments.",
    applies: (p) => (p.tan_registered ? yes("TAN registered") : no("No TAN")),
    periods: (f, t) => quarterly(f, t, (q, y) => (q === 1 ? ymd(y, 7, 31) : q === 2 ? ymd(y, 10, 31) : q === 3 ? ymd(y + 1, 1, 31) : ymd(y, 5, 31))), // Q3 ends in Dec: due 31 Jan next year
  },
  {
    code: "PF", name: "PF payment & ECR", authority: "payroll", service: "PAY-R", defaultRole: "bookkeeper",
    description: "Provident fund contributions for the month, with the electronic challan-cum-return.",
    applies: (p) => (p.pf_registered ? yes("PF registered") : no("No PF registration")),
    periods: (f, t) => monthly(f, t, nextMonthDay(15)),
  },
  {
    code: "ESI", name: "ESI payment", authority: "payroll", service: "PAY-R", defaultRole: "bookkeeper",
    description: "Employees' State Insurance contributions for the month.",
    applies: (p) => (p.esi_registered ? yes("ESI registered") : no("No ESI registration")),
    periods: (f, t) => monthly(f, t, nextMonthDay(15)),
  },
  {
    code: "PT", name: "Professional tax", authority: "state", service: "PAY-R", defaultRole: "bookkeeper",
    description: "State professional tax. Kerala: half-yearly, by 31 Aug (Apr–Sep) and end of Feb (Oct–Mar).",
    applies: (p) => (!p.pt_registered ? no("No professional tax registration") : PT_STATES.includes(p.state ?? "") ? yes(`Registered in ${p.state}`) : no(`${p.state ?? "This state"} isn't tracked yet`)),
    periods: (f, t) =>
      fyYears(f, t)
        .flatMap((fy) => [
          { label: `${fyLabel(fy)} H1`, start: ymd(fy, 4, 1), end: ymd(fy, 9, 30), due: ymd(fy, 8, 31) },
          { label: `${fyLabel(fy)} H2`, start: ymd(fy, 10, 1), end: ymd(fy + 1, 3, 31), due: ymd(fy + 1, 2, lastDay(fy + 1, 2)) },
        ])
        .filter((p) => between(p.due, f, t)),
  },
  {
    code: "ADV_TAX", name: "Advance tax", authority: "income_tax", service: "BK-M", defaultRole: "finance_manager",
    description: "Income tax paid in four instalments during the year (15%, 45%, 75%, 100%).",
    applies: (p) => (isCompany(p) || isLlp(p) ? yes("Companies and LLPs pay advance tax") : no("Switch on if tax liability is ₹10,000 or more")),
    periods: (f, t) =>
      fyYears(f, t)
        .flatMap((fy) => [ymd(fy, 6, 15), ymd(fy, 9, 15), ymd(fy, 12, 15), ymd(fy + 1, 3, 15)].map((due, i) => ({ label: `${fyLabel(fy)} #${i + 1}`, start: ymd(fy, 4, 1), end: ymd(fy + 1, 3, 31), due })))
        .filter((p) => between(p.due, f, t)),
  },
  {
    code: "TAX_AUDIT", name: "Tax audit report", authority: "income_tax", service: null, defaultRole: "finance_manager",
    description: "Tax audit report (Form 3CA/3CB with 3CD) under section 44AB.",
    applies: (p) => (p.tax_audit ? yes("Tax audit applicable") : no("Tax audit not applicable")),
    periods: (f, t) => annual(f, t, (fy) => ymd(fy + 1, 9, 30)),
  },
  {
    code: "ITR", name: "Income tax return", authority: "income_tax", service: null, defaultRole: "finance_manager",
    description: "Annual income tax return: 31 Oct for companies and audited accounts, otherwise 31 Jul.",
    applies: () => yes("Every business files a return"),
    periods: (f, t, p) => annual(f, t, (fy) => (isCompany(p) || p.tax_audit ? ymd(fy + 1, 10, 31) : ymd(fy + 1, 7, 31))),
  },
  {
    code: "AOC4", name: "AOC-4 (financial statements)", authority: "roc", service: null, defaultRole: "finance_manager",
    description: "Financial statements filed with the ROC within 30 days of the AGM (OPC: 180 days from year end).",
    applies: (p) => (isCompany(p) ? yes("Company") : no("Only for companies")),
    periods: (f, t, p) => annual(f, t, (fy) => (p.business_type === "opc" ? addDays(ymd(fy + 1, 3, 31), 180) : addDays(agmFor(p, fy), 30))),
  },
  {
    code: "MGT7", name: "MGT-7 (annual return)", authority: "roc", service: null, defaultRole: "finance_manager",
    description: "Annual return filed with the ROC within 60 days of the AGM.",
    applies: (p) => (isCompany(p) ? yes("Company") : no("Only for companies")),
    periods: (f, t, p) => annual(f, t, (fy) => addDays(agmFor(p, fy), 60)),
  },
  {
    code: "DIR3KYC", name: "DIR-3 KYC", authority: "roc", service: null, defaultRole: "finance_manager",
    description: "Yearly KYC of every director / designated partner holding a DIN.",
    applies: (p) => (isCompany(p) || isLlp(p) ? yes(isLlp(p) ? "LLP" : "Company") : no("Only for companies and LLPs")),
    periods: (f, t) => annual(f, t, (fy) => ymd(fy + 1, 9, 30)),
  },
  {
    code: "LLP11", name: "LLP Form 11", authority: "roc", service: null, defaultRole: "finance_manager",
    description: "LLP annual return, due 30 May.",
    applies: (p) => (isLlp(p) ? yes("LLP") : no("Only for LLPs")),
    periods: (f, t) => annual(f, t, (fy) => ymd(fy + 1, 5, 30)),
  },
  {
    code: "LLP8", name: "LLP Form 8", authority: "roc", service: null, defaultRole: "finance_manager",
    description: "LLP statement of account & solvency, due 30 Oct.",
    applies: (p) => (isLlp(p) ? yes("LLP") : no("Only for LLPs")),
    periods: (f, t) => annual(f, t, (fy) => ymd(fy + 1, 10, 30)),
  },
];

export const RULE_BY_CODE = new Map(RULES.map((r) => [r.code, r]));
export const AUTHORITY_LABELS: Record<Authority, string> = { gst: "GST", tds: "TDS", payroll: "Payroll", income_tax: "Income tax", roc: "ROC / MCA", state: "State" };
