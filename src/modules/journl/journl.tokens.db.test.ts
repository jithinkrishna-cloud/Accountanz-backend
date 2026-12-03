import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { TokenSet } from "./journl.client.js";

vi.mock("./journl.client.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./journl.client.js")>();
  return { ...real, refreshTokens: vi.fn() };
});

const { env } = await import("../../config/env.js");
const KEY = Buffer.alloc(32, 7).toString("base64");
Object.assign(env, {
  JOURNL_API_BASE_URL: "https://journl.example.com/integration/v1",
  JOURNL_CLIENT_ID: "cid",
  JOURNL_CLIENT_SECRET: "secret",
  JOURNL_TOKEN_KEY: KEY,
});

const { pool, execute, queryOne } = await import("../../database/connection.js");
const { encryptSecret, decryptSecret } = await import("../../utils/crypto.js");
const { JournlError, refreshTokens } = await import("./journl.client.js");
const { getAccessToken, forgetAccessToken, ReconnectRequired, RefreshCancelled } = await import("./journl.tokens.js");

const refreshMock = vi.mocked(refreshTokens);
const GRANT = "11111111-2222-3333-4444-555555555555";
const tokenSet = (refreshToken: string, accessToken = "A2"): TokenSet => ({ accessToken, expiresIn: 900, refreshToken, grantId: GRANT, companies: ["C1"] });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Row {
  status: string;
  grant_id: string;
  refresh_token_enc: string | null;
  refresh_token_expires_at: string | null;
  last_error_code: string | null;
}

/**
 * Serialised JournL token renewal against a real database. Creates its own client + connection rows (tagged) and
 * deletes them. Run with RUN_DB_TESTS=1.
 */
describe.skipIf(process.env.RUN_DB_TESTS !== "1")("journl token store (real DB)", () => {
  const tag = `zz-journl-tokens-${Date.now()}`;
  let clientId = 0;
  let connectionId = 0;

  /** Reads the row on a dedicated connection (never one a caller under test might be holding). */
  const readRow = async (): Promise<Row> => {
    const conn = await pool.getConnection();
    try {
      const [rows] = await conn.query(`SELECT status, grant_id, refresh_token_enc, refresh_token_expires_at, last_error_code FROM journl_connections WHERE id = ?`, [connectionId]);
      return (rows as Row[])[0];
    } finally {
      conn.release();
    }
  };

  beforeAll(async () => {
    clientId = (await execute(`INSERT INTO clients (legal_name) VALUES (?)`, [tag])).insertId;
  });

  beforeEach(async () => {
    refreshMock.mockReset();
    await execute(`DELETE FROM journl_connections WHERE client_id = ?`, [clientId]);
    connectionId = (
      await execute(
        `INSERT INTO journl_connections (client_id, journl_company_id, company_name, grant_id, refresh_token_enc, connected_via, status)
         VALUES (?, ?, ?, ?, ?, 'staff', 'connected')`,
        [clientId, `T${Date.now() % 1e9}`, tag, GRANT, encryptSecret("R1", KEY)],
      )
    ).insertId;
    forgetAccessToken(connectionId);
  });

  afterAll(async () => {
    await execute(`DELETE FROM journl_connections WHERE client_id = ?`, [clientId]);
    await execute(`DELETE FROM clients WHERE id = ?`, [clientId]);
    await pool.end();
  });

  it("concurrent callers trigger one refresh", async () => {
    refreshMock.mockImplementation(async () => {
      await sleep(100);
      return tokenSet("R2");
    });
    const tokens = await Promise.all(Array.from({ length: 5 }, () => getAccessToken(connectionId, GRANT)));
    expect(tokens).toEqual(["A2", "A2", "A2", "A2", "A2"]);
    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(refreshMock).toHaveBeenCalledWith("R1");
    const row = await readRow();
    expect(decryptSecret(row.refresh_token_enc!, KEY)).toBe("R2");
    expect(row.refresh_token_expires_at).not.toBeNull();
    // The cached token is reused, and it is keyed by grant: another grant id never sees it.
    expect(await getAccessToken(connectionId, GRANT)).toBe("A2");
    expect(refreshMock).toHaveBeenCalledTimes(1);
    await expect(getAccessToken(connectionId, "99999999-2222-3333-4444-555555555555")).rejects.toBeInstanceOf(RefreshCancelled);
  });

  it("invalid_grant marks needs_reconnect and it sticks", async () => {
    refreshMock.mockRejectedValue(new JournlError("Refresh token is invalid", 400, "invalid_grant", "req-1"));
    const err = await getAccessToken(connectionId, GRANT).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ReconnectRequired);
    expect((err as InstanceType<typeof ReconnectRequired>).reason).toBe("revoked_in_journl");
    // Read after the caller already has the exception, through a different connection: the update was committed.
    const row = await readRow();
    expect(row.status).toBe("needs_reconnect");
    expect(row.last_error_code).toBe("invalid_grant");
    // A later caller does not present the dead token again.
    await expect(getAccessToken(connectionId, GRANT)).rejects.toBeInstanceOf(RefreshCancelled);
    expect(refreshMock).toHaveBeenCalledTimes(1);
  });

  it("disconnected while waiting", async () => {
    refreshMock.mockResolvedValue(tokenSet("R2"));
    const other = await pool.getConnection();
    try {
      await other.beginTransaction();
      await other.query(`SELECT id FROM journl_connections WHERE id = ? FOR UPDATE`, [connectionId]);
      await other.query(`UPDATE journl_connections SET status = 'disconnected' WHERE id = ?`, [connectionId]);
      const pending = getAccessToken(connectionId, GRANT).catch((e: unknown) => e);
      await sleep(300); // the caller is now blocked on the row lock
      await other.commit();
      expect(await pending).toBeInstanceOf(RefreshCancelled);
    } finally {
      other.release();
    }
    expect(refreshMock).not.toHaveBeenCalled();
  });

  it("the stored token is never plaintext", async () => {
    refreshMock.mockResolvedValue(tokenSet("R2"));
    await getAccessToken(connectionId, GRANT);
    const row = await readRow();
    expect(row.refresh_token_enc!.startsWith("v1.")).toBe(true);
    expect(row.refresh_token_enc).not.toContain("R2");
  });
});
