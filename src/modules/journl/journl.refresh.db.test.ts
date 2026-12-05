import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./journl.client.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./journl.client.js")>();
  return { ...real, journlGet: vi.fn() };
});
vi.mock("./journl.tokens.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./journl.tokens.js")>();
  return { ...real, getAccessToken: vi.fn(async () => "ACCESS") };
});

const { env } = await import("../../config/env.js");
Object.assign(env, { JOURNL_API_BASE_URL: "https://journl.example.com/integration/v1", JOURNL_CLIENT_ID: "cid", JOURNL_CLIENT_SECRET: "secret", JOURNL_TOKEN_KEY: Buffer.alloc(32, 9).toString("base64") });

const { pool, execute, query, queryOne } = await import("../../database/connection.js");
const client = await import("./journl.client.js");
const { runRefresh } = await import("./journl.refresh.js");
const { todayIst } = await import("./journl.money.js");
const get = vi.mocked(client.journlGet);

/** Month index from April 2026 (April = 1); balances grow by month so each month's P&L is the same. */
const k = (d: string) => (Number(d.slice(0, 4)) - 2026) * 12 + Number(d.slice(5, 7)) - 3;
type Hook = (path: string, q: Record<string, unknown>) => Promise<void> | void;
let hook: Hook = () => undefined;

function fakeJournl() {
  get.mockImplementation(async (_t, fullPath, q = {}) => {
    const path = String(fullPath).replace(/^\/companies\/[^/]+/, "");
    await hook(path, q);
    const page = (data: unknown[]) => ({ body: { data, hasMore: false, nextCursor: null }, requestId: "rq" });
    switch (path) {
      case "/account-groups":
        return page([
          { id: "1", name: "Income", parentId: null, nature: "income", deleted: false },
          { id: "3", name: "Expenses", parentId: null, nature: "expense", deleted: false },
          { id: "4", name: "Assets", parentId: null, nature: "asset", deleted: false },
          { id: "27", name: "Cash-in-Hand", parentId: "4", nature: null, deleted: false },
          { id: "26", name: "Sundry Debtors", parentId: "4", nature: null, deleted: false },
        ]) as never;
      case "/accounts":
        return page([
          { id: "10", name: "Sales", groupId: "1", deleted: false },
          { id: "11", name: "Rent", groupId: "3", deleted: false },
          { id: "12", name: "Cash", groupId: "27", deleted: false },
          { id: "15", name: "Ravi Stores", groupId: "26", partySide: "customer", deleted: false },
        ]) as never;
      case "/stock-items":
        return page([]) as never;
      case "/totals": {
        const n = k(String(q.asOf));
        return {
          body: {
            data: {
              asOf: q.asOf,
              // Ravi Stores owes 250 (its open bill), the rest of the profit sits in cash.
              trialBalance: [{ ledgerId: 10, balance: `${1000 * n}.00` }, { ledgerId: 11, balance: `-${400 * n}.00` }, { ledgerId: 12, balance: `-${600 * n - 250}.00` }, { ledgerId: 15, balance: "-250.00" }],
              debitTotal: `${1000 * n}.00`, creditTotal: `${1000 * n}.00`, lineCount: 3 * n,
              voucherCounts: [{ baseTypeId: 1, vouchers: 5 * n }], unbalancedVouchers: [],
              outstanding: { receivable: "250.00", receivableBills: 1, payable: "0.00", payableBills: 0 },
            },
          },
          requestId: "rq",
        } as never;
      }
      case "/stock-valuation":
        return { body: { data: { asOf: q.asOf, method: "fifo", items: [] } }, requestId: "rq" } as never;
      case "/bill-allocations":
        return page([{ id: "a1", voucherId: "V-999", ledgerId: "15", billNo: "BILL-77", amount: "-250.00", date: "2026-11-01", dueDate: "2026-11-15", deleted: false }]) as never;
      case "/vouchers":
        return page([{ id: "V-999", updatedAt: "2026-12-01T10:00:00.000Z" }, { id: "V-998", updatedAt: "2026-12-02T09:00:00.000Z" }]) as never;
    }
    throw new Error(`unexpected ${path}`);
  });
}

/** The refresh job against a real database, with JournL mocked. Run with RUN_DB_TESTS=1. */
describe.skipIf(process.env.RUN_DB_TESTS !== "1")("journl refresh (real DB)", () => {
  const tag = `zz-journl-refresh-${Date.now()}`;
  let clientId = 0;
  let connId = 0;
  let ownerId = 0;
  const grant = "11111111-2222-3333-4444-555555555555";

  const dump = async () => ({
    snapshots: await query(`SELECT * FROM journl_snapshots WHERE connection_id = ? ORDER BY period_month`, [connId]),
    balances: await query(`SELECT b.* FROM journl_snapshot_balances b JOIN journl_snapshots s ON s.id = b.snapshot_id WHERE s.connection_id = ? ORDER BY b.snapshot_id, b.ledger_id`, [connId]),
    accounts: await query(`SELECT * FROM journl_accounts WHERE connection_id = ? ORDER BY ledger_id`, [connId]),
    ageing: await query(`SELECT * FROM journl_ageing WHERE connection_id = ? ORDER BY party_ledger_id`, [connId]),
  });
  const status = async () => (await queryOne<{ status: string }>(`SELECT status FROM journl_connections WHERE id = ?`, [connId]))!.status;

  beforeAll(async () => {
    clientId = (await execute(`INSERT INTO clients (legal_name) VALUES (?)`, [tag])).insertId;
    ownerId = (await execute(`INSERT INTO users (email, full_name, password_hash, portal_role, status) VALUES (?, ?, 'x', 'client_owner', 'active')`, [`${tag}@example.com`, "Owner"])).insertId;
    await execute(`INSERT INTO client_users (client_id, user_id, role) VALUES (?, ?, 'owner')`, [clientId, ownerId]);
  });

  beforeEach(async () => {
    hook = () => undefined;
    get.mockReset();
    fakeJournl();
    await execute(`DELETE FROM journl_connections WHERE client_id = ?`, [clientId]);
    connId = (
      await execute(
        `INSERT INTO journl_connections (client_id, journl_company_id, company_name, books_start_date, grant_id, connected_via, refresh_token_enc)
         VALUES (?, ?, 'Test Co', '2026-04-01', ?, 'staff', 'v1.x')`,
        [clientId, `T${Date.now() % 1e9}`, grant],
      )
    ).insertId;
  });

  afterAll(async () => {
    await execute(`DELETE FROM notifications WHERE user_id = ?`, [ownerId]);
    await execute(`DELETE FROM notifications WHERE client_id = ?`, [clientId]);
    await execute(`DELETE FROM clients WHERE id = ?`, [clientId]);
    await execute(`DELETE FROM users WHERE id = ?`, [ownerId]);
    await pool.end();
  });

  it("writes summaries only, with the month's figures", async () => {
    expect(await runRefresh(connId, "manual", null)).toMatchObject({ status: "succeeded" });
    const d = await dump();
    const today = todayIst();
    expect(d.snapshots.length).toBeGreaterThan(1);
    const nov = (d.snapshots as Record<string, unknown>[]).find((s) => String(s.period_month).startsWith("2026-11"))!;
    expect(nov).toMatchObject({ ledger_income: 1000, ledger_expense: 400, net_profit: 600, cash_in_hand: 4550, receivables: 250, receivable_bills: 1, is_current_period: 0 });
    const cur = (d.snapshots as Record<string, unknown>[]).find((s) => s.is_current_period === 1)!;
    expect(String(cur.as_of)).toBe(today);
    expect(d.accounts).toHaveLength(4);
    expect(d.ageing).toHaveLength(1);
    expect(JSON.stringify(d)).not.toMatch(/V-999|BILL-77/);
    const c = await queryOne<{ last_activity_at: string; last_success_at: string | null }>(`SELECT last_activity_at, last_success_at FROM journl_connections WHERE id = ?`, [connId]);
    expect(c!.last_activity_at).toBe("2026-12-02 09:00:00");
    expect(c!.last_success_at).not.toBeNull();
  });

  it("skips an overlapping run, and clears an abandoned one", async () => {
    const [a, b] = await Promise.all([runRefresh(connId, "manual", null), runRefresh(connId, "manual", null)]);
    expect([a.status, b.status].sort()).toEqual(["skipped", "succeeded"]);
    await execute(
      "INSERT INTO journl_refresh_runs (connection_id, `trigger`, grant_id, running_key, started_at) VALUES (?, 'manual', ?, ?, UTC_TIMESTAMP() - INTERVAL 21 MINUTE)",
      [connId, grant, connId],
    );
    expect((await runRefresh(connId, "manual", null)).status).toBe("succeeded");
  });

  it("revoked mid-run publishes nothing and notifies once", async () => {
    await runRefresh(connId, "manual", null);
    const before = await dump();
    let totals = 0;
    hook = (path) => {
      if (path === "/totals" && ++totals === 3) throw new client.JournlError("grant revoked", 401, "invalid_token");
    };
    expect((await runRefresh(connId, "manual", null)).status).toBe("failed");
    expect(await status()).toBe("needs_reconnect");
    expect(await dump()).toEqual(before);
    // The same incident again (set back to connected, same connected_at): no second notice.
    await execute(`UPDATE journl_connections SET status = 'connected' WHERE id = ?`, [connId]);
    totals = 0;
    await runRefresh(connId, "manual", null);
    const notices = await query<{ n: number }>(`SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND event_key LIKE 'journl-reconnect:%'`, [ownerId]);
    expect(Number(notices[0]!.n)).toBe(1);
  });

  it("a disconnect during a refresh cancels it and changes nothing", async () => {
    await runRefresh(connId, "manual", null);
    const before = await dump();
    let totals = 0;
    hook = async (path) => {
      if (path === "/totals" && ++totals === 2) await execute(`UPDATE journl_connections SET status = 'disconnected', disconnected_at = UTC_TIMESTAMP() WHERE id = ?`, [connId]);
    };
    const callsBefore = get.mock.calls.length;
    expect((await runRefresh(connId, "manual", null)).status).toBe("cancelled");
    // The paused call returned, then the next request saw the disconnect and stopped (totals #2, stock-valuation never asked).
    expect(get.mock.calls.length - callsBefore).toBe(3 + 2 + 1);
    expect(await dump()).toEqual(before);
  });

  it("a month that fails keeps its figures, marked, and the run is partial", async () => {
    await runRefresh(connId, "manual", null);
    hook = (path, q) => {
      if (path === "/totals" && String(q.asOf).startsWith("2026-06")) throw new client.JournlError("busy", 503, "unavailable");
    };
    expect((await runRefresh(connId, "manual", null)).status).toBe("partial");
    const rows = await query<{ period_month: string; refresh_failed: number }>(`SELECT period_month, refresh_failed FROM journl_snapshots WHERE connection_id = ? ORDER BY period_month`, [connId]);
    // June can't be read, and July needs June's balances as its opening, so both keep their old figures.
    expect(rows.filter((r) => r.refresh_failed).map((r) => r.period_month.slice(0, 7))).toEqual(["2026-06", "2026-07"]);
  });
});
