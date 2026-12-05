import { describe, expect, it } from "vitest";
import type { JAccount, JAccountGroup, JBillAllocation } from "./journl.client.js";
import { ageing, balanceSheet, classify, partyOutstanding, periodPnl, snapshotPlan, stockTotal, type Classified } from "./journl.figures.js";
import { fromPaise, fyStart, monthEnds, sumPaise, toPaise, todayIst } from "./journl.money.js";

const g = (id: string, name: string, parentId: string | null, nature: JAccountGroup["nature"] = null) =>
  ({ id, name, parentId, nature, deleted: false }) as unknown as JAccountGroup;
const acc = (id: string, name: string, groupId: string, partySide: JAccount["partySide"] = null) =>
  ({ id, name, groupId, partySide, deleted: false }) as unknown as JAccount;
const P = (s: string) => toPaise(s);
const S = (p: bigint) => fromPaise(p);

const groups = [
  g("1", "Income", null, "income"),
  g("2", "Sales Accounts", "1"),
  g("3", "Expenses", null, "expense"),
  g("4", "Assets", null, "asset"),
  g("27", "Cash-in-Hand", "4"),
  g("28", "Bank Accounts", "4"),
  g("26", "Sundry Debtors", "4"),
  g("5", "Liabilities", null, "liability"),
  g("22", "Sundry Creditors", "5"),
];
const accounts = [acc("10", "Sales", "2"), acc("11", "Rent", "3"), acc("12", "Cash", "27"), acc("13", "HDFC", "28"), acc("14", "Capital", "5"), acc("15", "Ravi Stores", "26", "customer"), acc("16", "Supplier Co", "22", "supplier")];
const cls: Classified = classify(groups, accounts);

describe("journl money and dates", () => {
  it("fyStart and monthEnds", () => {
    expect(fyStart("2026-12-03")).toBe("2026-04-01");
    expect(fyStart("2026-02-10")).toBe("2025-04-01");
    expect(fyStart("2027-03-31")).toBe("2026-04-01");
    expect(monthEnds("2026-01-15", "2026-03-02")).toEqual(["2026-01-31", "2026-02-28", "2026-03-31"]);
  });

  it("money is exact", () => {
    expect(fromPaise(sumPaise(["0.10", "0.20"].map(toPaise)))).toBe("0.30");
    expect(fromPaise(toPaise("-1234.5"))).toBe("-1234.50");
    expect(fromPaise(toPaise("0.00"))).toBe("0.00");
  });

  it("today is the Indian date", () => {
    expect(todayIst(new Date("2026-12-03T20:31:00Z"))).toBe("2026-12-04");
    expect(todayIst(new Date("2026-12-03T18:29:00Z"))).toBe("2026-12-03");
  });
});

describe("journl figures", () => {
  it("classifies ledgers by their nearest group with a nature, and finds cash", () => {
    expect(cls.get("10")).toMatchObject({ nature: "income", groupPath: "Income › Sales Accounts" });
    expect(cls.get("12")).toMatchObject({ nature: "asset", cashKind: "cash" });
    expect(cls.get("13")).toMatchObject({ nature: "asset", cashKind: "bank" });
    expect(cls.get("14")).toMatchObject({ nature: "liability", cashKind: null });
  });

  it("snapshotPlan skips months before books start", () => {
    const p = snapshotPlan("2026-12-03", "2026-07-10", "both");
    expect(p.monthEnds).toEqual(["2026-07-31", "2026-08-31", "2026-09-30", "2026-10-31", "2026-11-30"]);
    expect(p.baseline).toBeNull();
    expect(p.includeToday).toBe(true);
  });

  it("snapshotPlan for the current year starts with a baseline month-end", () => {
    const p = snapshotPlan("2026-06-15", "2020-04-01", "current");
    expect(p.monthEnds).toEqual(["2026-04-30", "2026-05-31"]);
    expect(p.baseline).toBe("2026-03-31");
    expect(snapshotPlan("2026-06-15", "2020-04-01", "previous")).toMatchObject({ baseline: "2025-03-31", includeToday: false });
  });

  it("periodPnl applies JournL's stock rule", () => {
    const r = periodPnl({
      opening: new Map([["10", P("100000.00")], ["11", P("-40000.00")]]),
      closing: new Map([["10", P("150000.00")], ["11", P("-70000.00")]]),
      classified: cls,
      openingStock: P("20000.00"),
      closingStock: P("35000.00"),
    });
    expect([S(r.ledgerIncome), S(r.ledgerExpense), S(r.netProfit)]).toEqual(["50000.00", "30000.00", "35000.00"]);
    expect(r.groups.map((x) => [x.path, S(x.amount)])).toEqual([["Income › Sales Accounts", "50000.00"], ["Expenses", "30000.00"]]);
  });

  it("a company without stock", () => {
    expect(stockTotal({ data: { asOf: "2026-12-03", method: "fifo", items: [] } })).toBe(0n);
    const r = periodPnl({ opening: null, closing: new Map([["10", P("500.00")], ["11", P("-200.00")]]), classified: cls, openingStock: 0n, closingStock: 0n });
    expect(S(r.netProfit)).toBe("300.00");
  });

  it("balanceSheet shows the opening difference and cash", () => {
    const r = balanceSheet({
      closing: new Map([["12", P("-200000.00")], ["13", P("-300000.00")], ["14", P("450000.00")]]),
      classified: cls,
      closingStock: P("35000.00"),
      netProfitToDate: P("60000.00"),
    });
    expect([S(r.assets), S(r.liabilities), S(r.openingDifference)]).toEqual(["535000.00", "450000.00", "25000.00"]);
    expect([S(r.cash.cash), S(r.cash.bank)]).toEqual(["200000.00", "300000.00"]);
  });

  it("ageing buckets", () => {
    const al = (id: string, ledgerId: string, billNo: string, amount: string, dueDate: string | null, date = "2026-06-01") =>
      ({ id, ledgerId, billNo, amount, dueDate, date, deleted: false }) as unknown as JBillAllocation;
    const rows = ageing(
      [
        al("1", "15", "A", "-1000.00", "2026-12-10"),
        al("2", "15", "B", "-500.00", "2026-10-01"),
        al("3", "15", "C", "-300.00", "2026-09-01"),
        al("4", "15", "C", "300.00", null, "2026-09-05"),
        al("5", "16", "P1", "800.00", "2026-08-01"),
      ],
      cls,
      "2026-12-03",
    );
    const r = rows.find((x) => x.partyLedgerId === "15")!;
    expect([r.side, S(r.notDue), S(r.d61_90), S(r.total)]).toEqual(["receivable", "1000.00", "500.00", "1500.00"]);
    const p = rows.find((x) => x.partyLedgerId === "16")!;
    expect([p.side, S(p.d90Plus)]).toEqual(["payable", "800.00"]);
  });

  // JournL's dashboard rule: whole party balances, only parties that owe on balance, only customers/suppliers.
  it("partyOutstanding counts whole balances of parties that owe", () => {
    const closing = new Map([
      ["15", P("-1200.00")], // customer owes 1,200
      ["16", P("-300.00")], // supplier paid in advance: not a payable
      ["12", P("-5000.00")], // cash: not a party, even with a debit balance
    ]);
    const r = partyOutstanding(closing, cls);
    expect([S(r.receivable), S(r.payable), r.customers, r.suppliers]).toEqual(["1200.00", "0.00", 1, 0]);
  });

  it("ageing with balances: total is the ledger balance, non-parties and parties in credit are left out", () => {
    const al = (id: string, ledgerId: string, billNo: string, amount: string, dueDate: string | null) =>
      ({ id, ledgerId, billNo, amount, dueDate, date: "2026-06-01", deleted: false }) as unknown as JBillAllocation;
    const rows = ageing(
      [al("1", "15", "A", "-1000.00", "2026-12-10"), al("2", "12", "X", "65000.00", null), al("3", "16", "P1", "800.00", "2026-08-01")],
      cls,
      "2026-12-03",
      new Map([["15", P("-1500.00")], ["16", P("-100.00")], ["12", P("-65000.00")]]),
    );
    expect(rows).toHaveLength(1);
    expect([rows[0]!.partyLedgerId, S(rows[0]!.notDue), S(rows[0]!.total)]).toEqual(["15", "1000.00", "1500.00"]);
  });
});
