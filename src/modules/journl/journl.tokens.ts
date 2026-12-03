import { pool, type Executor } from "../../database/connection.js";
import { decryptSecret, encryptSecret } from "../../utils/crypto.js";
import { JournlError, refreshTokens, type TokenSet } from "./journl.client.js";
import { journlConfig } from "./journl.config.js";
import { lockConnection, markNeedsReconnect, saveRefreshToken } from "./journl.repository.js";

/**
 * JournL access tokens live 15 minutes; refresh tokens rotate, and presenting an already-used refresh token makes
 * JournL revoke the whole grant. So renewal is serialised per connection with a MySQL row lock
 * (SELECT … FOR UPDATE), which holds across processes as well as across calls in this one. Access tokens are
 * cached in memory only, keyed by connection AND grant, so a reconnect (new grant) never reuses an old token.
 */

export class ReconnectRequired extends Error {
  constructor(
    readonly reason: "revoked_in_journl" | "company_not_found",
    message = "JournL needs to be reconnected",
  ) {
    super(message);
    this.name = "ReconnectRequired";
  }
}

/** The connection was disconnected, or reconnected with a new grant, while the caller was working. */
export class RefreshCancelled extends Error {
  constructor(message = "The JournL connection changed while refreshing") {
    super(message);
    this.name = "RefreshCancelled";
  }
}

/** JournL codes that mean the grant is dead: only a fresh connection fixes it. */
const DEAD_GRANT_CODES = new Set(["invalid_grant", "invalid_token"]);
const MIN_LIFETIME_MS = 60_000;
/**
 * JournL's refresh-token TTL is 90 days by default, but the token response doesn't include it, so the expiry we
 * store is computed (now + 90 days) rather than reported by JournL.
 */
const REFRESH_TTL_MS = 90 * 24 * 60 * 60 * 1000;

interface CachedToken {
  grantId: string;
  accessToken: string;
  expiresAt: number;
}
const cache = new Map<number, CachedToken>();

function cached(connectionId: number, grantId: string): string | null {
  const hit = cache.get(connectionId);
  return hit && hit.grantId === grantId && hit.expiresAt - Date.now() > MIN_LIFETIME_MS ? hit.accessToken : null;
}

function remember(connectionId: number, set: TokenSet, grantId: string) {
  cache.set(connectionId, { grantId, accessToken: set.accessToken, expiresAt: Date.now() + set.expiresIn * 1000 });
}

export function forgetAccessToken(connectionId: number) {
  cache.delete(connectionId);
}

/** Saves the first token set of a new grant (called inside the connect transaction) and caches its access token. */
export async function storeInitialTokens(db: Executor, connectionId: number, set: TokenSet) {
  const { tokenKey } = journlConfig();
  await saveRefreshToken(db, connectionId, encryptSecret(set.refreshToken, tokenKey), new Date(Date.now() + REFRESH_TTL_MS));
  remember(connectionId, set, set.grantId);
}

export async function getAccessToken(connectionId: number, grantId: string): Promise<string> {
  const hit = cached(connectionId, grantId);
  if (hit) return hit;

  const { tokenKey } = journlConfig();
  const conn = await pool.getConnection();
  let inTransaction = false;
  try {
    await conn.beginTransaction();
    inTransaction = true;

    // Blocks while another caller (in any process) is renewing this connection.
    const row = await lockConnection(conn, connectionId);
    if (!row || row.status !== "connected" || row.grant_id !== grantId) throw new RefreshCancelled();

    // Another caller in this process may have renewed while we waited for the lock.
    const renewed = cached(connectionId, grantId);
    if (renewed) {
      await conn.commit();
      inTransaction = false;
      return renewed;
    }

    if (!row.refresh_token_enc) {
      await markNeedsReconnect(conn, connectionId, "missing_refresh_token", "No JournL refresh token is stored for this connection");
      await conn.commit();
      inTransaction = false;
      throw new ReconnectRequired("revoked_in_journl");
    }

    let set: TokenSet;
    try {
      set = await refreshTokens(decryptSecret(row.refresh_token_enc, tokenKey));
    } catch (err) {
      if (err instanceof JournlError && DEAD_GRANT_CODES.has(err.code)) {
        // Commit the status change BEFORE throwing, so the exception can't roll it back.
        await markNeedsReconnect(conn, connectionId, err.code, err.message);
        await conn.commit();
        inTransaction = false;
        forgetAccessToken(connectionId);
        throw new ReconnectRequired("revoked_in_journl");
      }
      throw err;
    }

    // R1 is now spent: the new refresh token must be what the row holds from here on.
    await saveRefreshToken(conn, connectionId, encryptSecret(set.refreshToken, tokenKey), new Date(Date.now() + REFRESH_TTL_MS));
    await conn.commit();
    inTransaction = false;
    remember(connectionId, set, grantId);
    return set.accessToken;
  } catch (err) {
    if (inTransaction) await conn.rollback().catch(() => undefined);
    throw err;
  } finally {
    conn.release();
  }
}
