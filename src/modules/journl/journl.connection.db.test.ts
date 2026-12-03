import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { TokenSet } from "./journl.client.js";

vi.mock("./journl.client.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./journl.client.js")>();
  return { ...real, exchangeCode: vi.fn(), revokeGrant: vi.fn(), journlGet: vi.fn() };
});
vi.mock("./journl.queue.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./journl.queue.js")>();
  return { ...real, enqueueRefresh: vi.fn(real.enqueueRefresh) };
});

const { env } = await import("../../config/env.js");
const KEY = Buffer.alloc(32, 9).toString("base64");
Object.assign(env, {
  JOURNL_API_BASE_URL: "https://journl.example.com/integration/v1",
  JOURNL_CLIENT_ID: "cid",
  JOURNL_CLIENT_SECRET: "secret",
  JOURNL_TOKEN_KEY: KEY,
});

const { pool, execute, query, queryOne } = await import("../../database/connection.js");
const { decryptSecret } = await import("../../utils/crypto.js");
const client = await import("./journl.client.js");
const queue = await import("./journl.queue.js");
const { connectWithCode, disconnect } = await import("./journl.connection.service.js");
const { updateClient } = await import("../clients/client.service.js");

const exchange = vi.mocked(client.exchangeCode);
const revoke = vi.mocked(client.revokeGrant);
const get = vi.mocked(client.journlGet);
const enqueueSpy = vi.mocked(queue.enqueueRefresh);

let seq = 0;
const tokenSet = (companies: string[], refreshToken = `R-${++seq}`): TokenSet => ({
  accessToken: `A-${seq}`,
  expiresIn: 900,
  refreshToken,
  grantId: `00000000-0000-0000-0000-${String(seq).padStart(12, "0")}`,
  companies,
});
const company = (id: string) => ({ body: { data: { id, name: `Company ${id}`, gstin: "27AAICB3918J1CT", booksStartDate: "2026-04-01" } }, requestId: null });

/** Connect and disconnect against a real database, with JournL mocked. Run with RUN_DB_TESTS=1. */
describe.skipIf(process.env.RUN_DB_TESTS !== "1")("journl connect/disconnect (real DB)", () => {
  const tag = `zz-journl-conn-${Date.now()}`;
  const co = (n: number) => `Z${Date.now() % 1e8}${n}`;
  let a = 0;
  let b = 0;
  let actor: { id: number; email: string; fullName: string; role: "super_admin" };

  const conn = (clientId: number) =>
    queryOne<{ status: string; refresh_token_enc: string | null; journl_company_id: string; id: number }>(
      `SELECT id, status, refresh_token_enc, journl_company_id FROM journl_connections WHERE client_id = ?`,
      [clientId],
    );
  const software = async (clientId: number) =>
    (await queryOne<{ accounting_software: string }>(`SELECT accounting_software FROM clients WHERE id = ?`, [clientId]))!.accounting_software;

  beforeAll(async () => {
    const user = await queryOne<{ id: number; email: string; full_name: string }>(
      `SELECT id, email, full_name FROM users WHERE portal_role = 'super_admin' ORDER BY id LIMIT 1`,
    );
    actor = { id: user!.id, email: user!.email, fullName: user!.full_name, role: "super_admin" };
    a = (await execute(`INSERT INTO clients (legal_name) VALUES (?)`, [`${tag}-a`])).insertId;
    b = (await execute(`INSERT INTO clients (legal_name) VALUES (?)`, [`${tag}-b`])).insertId;
  });

  beforeEach(async () => {
    exchange.mockReset();
    revoke.mockReset().mockResolvedValue(undefined);
    get.mockReset().mockImplementation(async (_t, path) => company(String(path).split("/").pop()!) as never);
    enqueueSpy.mockClear();
    await execute(`DELETE FROM journl_connections WHERE client_id IN (?, ?)`, [a, b]);
    await execute(`UPDATE clients SET accounting_software = 'none' WHERE id IN (?, ?)`, [a, b]);
  });

  afterAll(async () => {
    await execute(`DELETE FROM jobs WHERE kind = 'journl.refresh' AND JSON_EXTRACT(payload, '$.connectionId') IN (SELECT id FROM journl_connections WHERE client_id IN (?, ?))`, [a, b]);
    await execute(`DELETE FROM journl_connections WHERE client_id IN (?, ?)`, [a, b]);
    await execute(`DELETE FROM audit_logs WHERE client_id IN (?, ?)`, [a, b]);
    await execute(`DELETE FROM clients WHERE id IN (?, ?)`, [a, b]);
    await pool.end();
  });

  it("connects a one-company code", async () => {
    const c = co(1);
    exchange.mockResolvedValue(tokenSet([c], "R-SECRET"));
    const view = await connectWithCode(actor, a, "BPC-AAAAA-BBBBB-CCCCC-DDDDD", "staff");

    expect(view).toMatchObject({ status: "connected", companyName: `Company ${c}`, connectedVia: "staff" });
    expect(view).not.toHaveProperty("grantId");
    const row = await conn(a);
    expect(row!.status).toBe("connected");
    expect(row!.refresh_token_enc!.startsWith("v1.")).toBe(true);
    expect(row!.refresh_token_enc).not.toContain("R-SECRET");
    expect(decryptSecret(row!.refresh_token_enc!, KEY)).toBe("R-SECRET");
    expect(await software(a)).toBe("journl");

    const audits = await query<{ details: string }>(`SELECT details FROM audit_logs WHERE client_id = ? AND action = 'journl.connected'`, [a]);
    expect(audits).toHaveLength(1);
    expect(audits[0]!.details).not.toContain("BPC-");
    const jobs = await query<{ job_key: string }>(`SELECT job_key FROM jobs WHERE job_key LIKE ?`, [`journl.refresh:${row!.id}:connect:%`]);
    expect(jobs).toHaveLength(1);
    expect(revoke).not.toHaveBeenCalled();
  });

  it("rejects a two-company code and revokes it", async () => {
    exchange.mockResolvedValue(tokenSet([co(1), co(2)], "R-TWO"));
    await expect(connectWithCode(actor, a, "BPC-X", "staff")).rejects.toMatchObject({ status: 400, message: expect.stringContaining("covers 2 companies") });
    expect(revoke).toHaveBeenCalledWith("R-TWO");
    expect(await conn(a)).toBeNull();
  });

  it("invalid_grant gives the different-app hint", async () => {
    exchange.mockRejectedValue(new client.JournlError("x", 400, "invalid_grant"));
    await expect(connectWithCode(actor, a, "BPC-X", "staff")).rejects.toMatchObject({ status: 400, message: expect.stringContaining("created for a different app") });
  });

  it("rejects a company linked to another client, and a disconnected company is free again", async () => {
    const c = co(3);
    exchange.mockResolvedValueOnce(tokenSet([c]));
    await connectWithCode(actor, a, "BPC-X", "staff");

    exchange.mockResolvedValueOnce(tokenSet([c], "R-B1"));
    await expect(connectWithCode(actor, b, "BPC-Y", "staff")).rejects.toMatchObject({ status: 409 });
    expect(revoke).toHaveBeenCalledWith("R-B1");

    await disconnect(actor, a, "staff");
    exchange.mockResolvedValueOnce(tokenSet([c], "R-B2"));
    const view = await connectWithCode(actor, b, "BPC-Z", "staff");
    expect(view.status).toBe("connected");
    expect((await conn(a))!.status).toBe("disconnected");
    expect((await conn(a))!.journl_company_id).toBe(c);
  });

  it("disconnect revokes, clears the token and keeps the accounting software", async () => {
    exchange.mockResolvedValue(tokenSet([co(4)], "R-DISC"));
    await connectWithCode(actor, a, "BPC-X", "staff");
    const view = await disconnect(actor, a, "staff");

    expect(view.status).toBe("disconnected");
    expect(view.purgeOn).not.toBeNull();
    expect(revoke).toHaveBeenCalledWith("R-DISC");
    expect((await conn(a))!.refresh_token_enc).toBeNull();
    expect(await software(a)).toBe("journl");
  });

  it("disconnecting one client leaves another alone", async () => {
    exchange.mockResolvedValueOnce(tokenSet([co(5)], "R-A")).mockResolvedValueOnce(tokenSet([co(6)], "R-B"));
    await connectWithCode(actor, a, "BPC-X", "staff");
    await connectWithCode(actor, b, "BPC-Y", "staff");
    const before = await conn(b);
    await disconnect(actor, a, "staff");
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledWith("R-A");
    expect(await conn(b)).toEqual(before);
  });

  it("connect is atomic with its first refresh", async () => {
    exchange.mockResolvedValue(tokenSet([co(7)], "R-ATOMIC"));
    enqueueSpy.mockRejectedValueOnce(new Error("queue down"));
    await expect(connectWithCode(actor, a, "BPC-X", "staff")).rejects.toThrow("queue down");
    expect(await conn(a)).toBeNull();
    expect(await software(a)).toBe("none");
    expect(revoke).toHaveBeenCalledWith("R-ATOMIC");
  });

  it("refuses a second connect while connected", async () => {
    exchange.mockResolvedValueOnce(tokenSet([co(8)]));
    await connectWithCode(actor, a, "BPC-X", "staff");
    await expect(connectWithCode(actor, a, "BPC-Y", "staff")).rejects.toMatchObject({ status: 409 });
    expect(exchange).toHaveBeenCalledTimes(1);
  });

  it("software can't be set to none while connected", async () => {
    exchange.mockResolvedValue(tokenSet([co(9)]));
    await connectWithCode(actor, a, "BPC-X", "staff");
    await expect(updateClient(actor, a, { accounting_software: "none" })).rejects.toMatchObject({ message: "Disconnect JournL first" });
    await disconnect(actor, a, "staff");
    await expect(updateClient(actor, a, { accounting_software: "none" })).resolves.toBeTruthy();
  });
});
