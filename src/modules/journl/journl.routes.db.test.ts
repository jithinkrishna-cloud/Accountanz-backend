import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("./journl.client.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./journl.client.js")>();
  return { ...real, journlGet: vi.fn() };
});

const { env } = await import("../../config/env.js");
Object.assign(env, { JOURNL_API_BASE_URL: "https://journl.example.com/integration/v1", JOURNL_CLIENT_ID: "cid", JOURNL_CLIENT_SECRET: "secret", JOURNL_TOKEN_KEY: Buffer.alloc(32, 9).toString("base64") });

const { pool, execute, query, queryOne } = await import("../../database/connection.js");
const { createApp } = await import("../../app.js");
const { signAccessToken, ACCESS_COOKIE } = await import("../auth/auth.tokens.js");

/** The JournL staff and portal routes on the real app and database. Run with RUN_DB_TESTS=1. */
describe.skipIf(process.env.RUN_DB_TESTS !== "1")("journl routes (real DB)", () => {
  const tag = `zz-journl-routes-${Date.now()}`;
  let server: Server;
  let base = "";
  let clientId = 0;
  let connId = 0;
  const users: Record<"booker" | "outsider" | "manager" | "owner", { id: number; role: string }> = {} as never;

  const call = async (who: keyof typeof users, method: string, path: string, body?: unknown) => {
    const u = users[who];
    const res = await fetch(`${base}/api${path}`, {
      method,
      headers: { Cookie: `${ACCESS_COOKIE}=${signAccessToken(u.id, u.role as never)}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, unknown> };
  };

  beforeAll(async () => {
    const mk = async (key: keyof typeof users, role: string) => {
      const id = (await execute(`INSERT INTO users (email, full_name, password_hash, portal_role, status) VALUES (?, ?, 'x', ?, 'active')`, [`${tag}-${key}@example.com`, `${key} ${tag}`, role])).insertId;
      users[key] = { id, role };
    };
    await mk("booker", "bookkeeper");
    await mk("outsider", "bookkeeper");
    await mk("manager", "finance_manager");
    await mk("owner", "client_owner");
    clientId = (await execute(`INSERT INTO clients (legal_name, status) VALUES (?, 'active')`, [tag])).insertId;
    await execute(`INSERT INTO client_users (client_id, user_id, role) VALUES (?, ?, 'owner')`, [clientId, users.owner.id]);
    await execute(
      `INSERT INTO assignments (client_id, user_id, team_role, valid_from) VALUES (?, ?, 'bookkeeper', CURDATE() - INTERVAL 1 DAY), (?, ?, 'finance_manager', CURDATE() - INTERVAL 1 DAY)`,
      [clientId, users.booker.id, clientId, users.manager.id],
    );
    connId = (
      await execute(
        `INSERT INTO journl_connections (client_id, journl_company_id, company_name, books_start_date, grant_id, connected_via, refresh_token_enc, last_success_at)
         VALUES (?, ?, 'Test Co', '2026-04-01', UUID(), 'staff', 'v1.x', UTC_TIMESTAMP())`,
        [clientId, `R${Date.now() % 1e9}`],
      )
    ).insertId;
    for (const [pm, asOf, current] of [["2026-10-01", "2026-10-31", 0], ["2026-11-01", "2026-11-30", 0]] as const) {
      await execute(
        `INSERT INTO journl_snapshots (connection_id, period_month, as_of, is_current_period, journl_company_id, ledger_income, ledger_expense, opening_stock,
           closing_stock, net_profit, assets, liabilities, net_profit_to_date, opening_difference, receivables, payables, cash_in_hand, bank_balance, bank_overdraft,
           voucher_counts, pnl_groups, bs_groups)
         VALUES (?, ?, ?, ?, 'x', 100000, 60000, 0, 0, 40000, 500000, 300000, 200000, 0, 25000, 12000, 5000, 80000, 0, '{"total":10,"month":5}', '[]', '[]')`,
        [connId, pm, asOf, current],
      );
    }
    server = createApp().listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 60_000);

  afterAll(async () => {
    server?.close();
    await execute(`DELETE FROM jobs WHERE job_key LIKE ?`, [`journl.refresh:${connId}:%`]);
    await execute(`DELETE FROM notifications WHERE client_id = ?`, [clientId]);
    await execute(`DELETE FROM audit_logs WHERE client_id = ?`, [clientId]);
    await execute(`DELETE FROM clients WHERE id = ?`, [clientId]);
    const ids = Object.values(users).map((u) => u.id);
    await execute(`DELETE FROM audit_logs WHERE actor_id IN (${ids.map(() => "?").join(", ")})`, ids);
    await execute(`DELETE FROM users WHERE id IN (${ids.map(() => "?").join(", ")})`, ids);
    await pool.end();
  }, 60_000);

  it("only staff on the client see its figures", async () => {
    expect((await call("outsider", "GET", `/team/journl/clients/${clientId}`)).status).toBe(404);
    const r = await call("booker", "GET", `/team/journl/clients/${clientId}?month=2026-11`);
    expect(r.status).toBe(200);
    expect(r.body.period).toMatchObject({ month: "2026-11", income: "100000.00", netProfit: "40000.00", cash: { bank: "80000.00" } });
    expect((r.body.previous as { month: string }).month).toBe("2026-10");
    expect(r.body.notAvailable).toContain("Bank reconciliation");
  });

  it("refresh now is limited to once in 5 minutes and queues one job", async () => {
    const [a, b] = await Promise.all([call("booker", "POST", `/team/journl/clients/${clientId}/refresh`), call("manager", "POST", `/team/journl/clients/${clientId}/refresh`)]);
    expect([a.status, b.status].sort()).toEqual([202, 429]);
    const jobs = await query(`SELECT id FROM jobs WHERE job_key LIKE ?`, [`journl.refresh:${connId}:manual:%`]);
    expect(jobs).toHaveLength(1);
    expect((await call("outsider", "POST", `/team/journl/clients/${clientId}/refresh`)).status).toBe(404);
  });

  it("the team writes, a reviewer publishes, and only then the client sees the month", async () => {
    const month = `/team/journl/clients/${clientId}/results/2026-11`;
    expect((await call("manager", "POST", `${month}/publish`)).status).toBe(400); // no commentary yet
    expect((await call("booker", "PUT", month, { commentary: "Sales held steady; rent is the main cost." })).status).toBe(200);
    expect((await call("owner", "GET", "/app/financials")).body.items).toEqual([]);
    expect((await call("booker", "POST", `${month}/publish`)).status).toBe(403); // a bookkeeper isn't a reviewer
    expect((await call("manager", "POST", `/team/journl/clients/${clientId}/results/2026-12/publish`)).status).toBe(409); // no closed month
    const pub = await call("manager", "POST", `${month}/publish`);
    expect(pub.status).toBe(200);
    expect(pub.body.result).toMatchObject({ status: "published" });

    // The books change later: the client still sees what was approved.
    await execute(`UPDATE journl_snapshots SET net_profit = 1 WHERE connection_id = ? AND period_month = '2026-11-01'`, [connId]);
    const items = (await call("owner", "GET", "/app/financials")).body.items as { month: string; commentary: string; figures: { netProfit: string } }[];
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ month: "2026-11", commentary: "Sales held steady; rent is the main cost.", figures: { netProfit: "40000.00" } });
    expect((await call("booker", "PUT", month, { commentary: "changed" })).status).toBe(409);

    expect((await call("manager", "POST", `${month}/withdraw`)).status).toBe(200);
    expect((await call("owner", "GET", "/app/financials")).body.items).toEqual([]);
    const notice = await queryOne(`SELECT id FROM notifications WHERE user_id = ? AND event_key LIKE 'journl-results:%'`, [users.owner.id]);
    expect(notice).not.toBeNull();
  });

  it("the portal gets the connection status, never figures", async () => {
    const r = await call("owner", "GET", "/app/journl");
    expect(r.status).toBe(200);
    expect(Object.keys(r.body).sort()).toEqual(["companyName", "lastSyncAt", "status"]);
    expect((await call("owner", "GET", `/team/journl/clients/${clientId}`)).status).toBe(403);
  });
});
