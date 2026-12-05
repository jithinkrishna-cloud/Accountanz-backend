import { afterAll, beforeAll, describe, expect, it } from "vitest";

const { env } = await import("../../config/env.js");
Object.assign(env, { JOURNL_API_BASE_URL: "https://journl.example.com/integration/v1", JOURNL_CLIENT_ID: "cid", JOURNL_CLIENT_SECRET: "secret", JOURNL_TOKEN_KEY: Buffer.alloc(32, 9).toString("base64") });

const { pool, execute, query, queryOne } = await import("../../database/connection.js");
const { purgeDisconnected, scheduleRefreshes } = await import("./journl.job.js");

/** Scheduling and retention against a real database. Run with RUN_DB_TESTS=1. */
describe.skipIf(process.env.RUN_DB_TESTS !== "1")("journl schedule and purge (real DB)", () => {
  const tag = `zz-journl-job-${Date.now()}`;
  const ids: number[] = [];
  const connections: number[] = [];

  const connect = async (n: number, status: string, disconnectedDaysAgo: number | null) => {
    const clientId = (await execute(`INSERT INTO clients (legal_name) VALUES (?)`, [`${tag}-${n}`])).insertId;
    ids.push(clientId);
    const id = (
      await execute(
        `INSERT INTO journl_connections (client_id, journl_company_id, company_name, grant_id, connected_via, status, disconnected_at)
         VALUES (?, ?, 'Co', UUID(), 'staff', ?, IF(? IS NULL, NULL, UTC_TIMESTAMP() - INTERVAL ? DAY))`,
        [clientId, `J${Date.now() % 1e8}${n}`, status, disconnectedDaysAgo, disconnectedDaysAgo ?? 0],
      )
    ).insertId;
    connections.push(id);
    await execute(`INSERT INTO journl_snapshots (connection_id, period_month, as_of, journl_company_id) VALUES (?, '2026-11-01', '2026-11-30', 'x')`, [id]);
    return { clientId, id };
  };

  beforeAll(async () => {
    await execute(`DELETE FROM jobs WHERE kind = 'journl.refresh'`);
  });

  afterAll(async () => {
    await execute(`DELETE FROM jobs WHERE kind = 'journl.refresh'`);
    if (ids.length) await execute(`DELETE FROM clients WHERE id IN (${ids.map(() => "?").join(", ")})`, ids);
    await pool.end();
  });

  it("queues each night's refresh once, whoever checks", async () => {
    const { id } = await connect(1, "connected", null);
    const now = new Date("2026-12-03T21:00:00Z"); // 02:30 IST on 4 Dec
    await scheduleRefreshes(now);
    await scheduleRefreshes(now);
    const jobs = await query<{ job_key: string }>(`SELECT job_key FROM jobs WHERE kind = 'journl.refresh' AND job_key LIKE ?`, [`journl.refresh:${id}:%`]);
    expect(jobs.map((j) => j.job_key).sort()).toEqual([`journl.refresh:${id}:nightly:2026-12-04`, `journl.refresh:${id}:weekly:2026-11-29`]);
  });

  it("purges only connections disconnected more than 90 days ago, with their figures", async () => {
    const old = await connect(2, "disconnected", 91);
    const recent = await connect(3, "disconnected", 89);
    const live = await connect(4, "connected", null);
    expect(await purgeDisconnected()).toBeGreaterThanOrEqual(1);
    const left = await query<{ id: number }>(`SELECT id FROM journl_connections WHERE id IN (?, ?, ?)`, [old.id, recent.id, live.id]);
    expect(left.map((r) => r.id).sort()).toEqual([recent.id, live.id].sort());
    expect(await queryOne(`SELECT id FROM journl_snapshots WHERE connection_id = ?`, [old.id])).toBeNull();
    expect(await queryOne(`SELECT id FROM clients WHERE id = ?`, [old.clientId])).not.toBeNull();
  });
});
