import { withTransaction } from "../../database/connection.js";
import type { AuthUser } from "../../types/auth.types.js";
import { AppError } from "../../utils/app-error.js";
import { decryptSecret } from "../../utils/crypto.js";
import { logger } from "../../utils/logger.js";
import { recordAudit } from "../audit/audit.service.js";
import { findClientById } from "../clients/client.repository.js";
import { exchangeCode, journlGet, JournlError, revokeGrant, type JCompany, type TokenSet } from "./journl.client.js";
import { journlConfig, journlConfigured } from "./journl.config.js";
import { enqueueRefresh } from "./journl.queue.js";
import * as repo from "./journl.repository.js";
import { forgetAccessToken, storeInitialTokens } from "./journl.tokens.js";

export type ConnectVia = "client_portal" | "staff";

/** What a connection looks like to the app: no ids, grants or tokens. */
export interface ConnectionView {
  status: repo.JournlConnectionStatus;
  companyName: string;
  companyGstin: string | null;
  connectedAt: string;
  connectedVia: ConnectVia;
  disconnectedAt: string | null;
  lastSuccessAt: string | null;
  lastAttemptAt: string | null;
  lastError: string | null;
  stale: boolean;
  /** When a disconnected client's read-only figures are deleted. */
  purgeOn: string | null;
}

const STALE_MS = 36 * 60 * 60 * 1000;
const RETENTION_DAYS = 90;

/** MySQL DATETIMEs here are UTC; mysql2 may hand them back as Date or string. */
function iso(v: string | Date | null): string | null {
  if (v == null) return null;
  const d = v instanceof Date ? v : new Date(`${String(v).replace(" ", "T")}Z`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function toView(row: repo.JournlConnectionRow, now = Date.now()): ConnectionView {
  const lastSuccessAt = iso(row.last_success_at);
  const disconnectedAt = iso(row.disconnected_at);
  // Not yet refreshed isn't stale; a failed last attempt, or no success for 36 hours, is.
  const stale =
    row.status === "connected" &&
    lastSuccessAt != null &&
    (now - new Date(lastSuccessAt).getTime() > STALE_MS || row.last_error_code != null);
  const purgeOn = disconnectedAt ? new Date(new Date(disconnectedAt).getTime() + RETENTION_DAYS * 86_400_000).toISOString() : null;
  return {
    status: row.status,
    companyName: row.company_name,
    companyGstin: row.company_gstin,
    connectedAt: iso(row.connected_at) ?? "",
    connectedVia: row.connected_via,
    disconnectedAt,
    lastSuccessAt,
    lastAttemptAt: iso(row.last_attempt_at),
    lastError: row.last_error_message,
    stale,
    purgeOn,
  };
}

export async function connectionView(clientId: number): Promise<ConnectionView | null> {
  const row = await repo.findConnectionByClient(clientId);
  return row ? toView(row) : null;
}

/** Best effort: a grant we won't keep must not stay live in JournL, but failing to revoke it isn't the user's error. */
async function discardGrant(set: TokenSet) {
  try {
    await revokeGrant(set.refreshToken);
  } catch (err) {
    logger.warn({ code: err instanceof JournlError ? err.code : "unknown" }, "journl: couldn't revoke an unused grant");
  }
}

function journlUnavailable(err: unknown): never {
  if (err instanceof JournlError) {
    logger.warn({ code: err.code, status: err.status, requestId: err.requestId }, "journl connect failed");
    throw new AppError("UNAVAILABLE", "JournL didn't respond properly. Try again in a minute.");
  }
  throw err;
}

const isDuplicate = (err: unknown) => (err as { code?: string } | null)?.code === "ER_DUP_ENTRY";

export async function connectWithCode(actor: AuthUser, clientId: number, code: string, via: ConnectVia): Promise<ConnectionView> {
  if (!journlConfigured()) throw new AppError("UNAVAILABLE", "JournL isn't set up in Accountanz yet.");
  const client = await findClientById(clientId);
  if (!client) throw AppError.notFound("Client");

  const existing = await repo.findConnectionByClient(clientId);
  if (existing?.status === "connected") throw AppError.conflict("This client is already connected. Disconnect first.");

  let set: TokenSet;
  try {
    set = await exchangeCode(code.trim());
  } catch (err) {
    if (err instanceof JournlError && err.code === "invalid_grant") {
      throw new AppError(
        "VALIDATION_ERROR",
        "This code didn't work. It may have expired (codes last 10 minutes), been used already, or been created for a different app. In JournL, create a new connection code for Accountanz.",
        { fieldErrors: { code: ["This code didn't work"] } },
      );
    }
    return journlUnavailable(err);
  }

  // From here on the grant is live in JournL: every path that doesn't keep it must revoke it.
  let kept = false;
  try {
    if (set.companies.length !== 1) {
      throw new AppError(
        "VALIDATION_ERROR",
        `This code covers ${set.companies.length} companies. Create a code in JournL for this client's company only.`,
        { fieldErrors: { code: ["Use a code for one company"] } },
      );
    }
    const companyId = set.companies[0]!;
    let company: JCompany;
    try {
      ({ body: { data: company } } = await journlGet<{ data: JCompany }>(set.accessToken, `/companies/${encodeURIComponent(companyId)}`));
    } catch (err) {
      return journlUnavailable(err);
    }

    const holder = await repo.findActiveByCompany(companyId);
    if (holder && holder.client_id !== clientId) throw AppError.conflict("That JournL company is already connected to another client.");

    const connectionId = await withTransaction(async (conn) => {
      // Serialises two connects for the same client; the active-company unique key serialises them across clients.
      const mine = await repo.lockConnectionByClient(conn, clientId);
      if (mine?.status === "connected") throw AppError.conflict("This client is already connected. Disconnect first.");
      let id: number;
      try {
        id = await repo.saveConnected(conn, mine?.id ?? null, {
          clientId,
          companyId,
          companyName: company.name,
          companyGstin: company.gstin && company.gstin.length === 15 ? company.gstin : null,
          booksStartDate: company.booksStartDate,
          grantId: set.grantId,
          connectedBy: actor.id,
          via,
        });
      } catch (err) {
        if (isDuplicate(err)) throw AppError.conflict("That JournL company is already connected to another client.");
        throw err;
      }
      forgetAccessToken(id);
      await storeInitialTokens(conn, id, set);
      await repo.setClientAccountingSoftware(conn, clientId, "journl");
      await recordAudit(
        actor,
        {
          action: "journl.connected",
          entityType: "JournlConnection",
          entityId: id,
          clientId,
          details: `${company.name} (via ${via === "staff" ? "staff" : "client portal"})`,
        },
        conn,
      );
      await enqueueRefresh(id, "connect", actor.id, new Date().toISOString(), conn);
      return id;
    });
    kept = true;

    const row = await repo.findConnection(connectionId);
    return toView(row!);
  } finally {
    if (!kept) await discardGrant(set);
  }
}

export async function disconnect(actor: AuthUser, clientId: number, reason: "staff" | "client"): Promise<ConnectionView> {
  const existing = await repo.findConnectionByClient(clientId);
  if (!existing) throw AppError.notFound("JournL connection");
  if (existing.status === "disconnected") return toView(existing);

  // Under the same row lock token renewal uses, so a renewal waiting on it sees `disconnected` and stops.
  const refreshToken = await withTransaction(async (conn) => {
    const row = await repo.lockConnection(conn, existing.id);
    if (!row || row.status === "disconnected") return null;
    let token: string | null = null;
    if (row.refresh_token_enc && journlConfigured()) {
      try {
        token = decryptSecret(row.refresh_token_enc, journlConfig().tokenKey);
      } catch {
        token = null; // a key change makes it unreadable; JournL expires it on its own
      }
    }
    await repo.markDisconnected(conn, row.id, actor.id, reason);
    await recordAudit(
      actor,
      { action: "journl.disconnected", entityType: "JournlConnection", entityId: row.id, clientId, details: `${row.company_name} (by ${reason})` },
      conn,
    );
    return token;
  });

  forgetAccessToken(existing.id);
  if (refreshToken) {
    try {
      await revokeGrant(refreshToken);
    } catch (err) {
      logger.warn({ code: err instanceof JournlError ? err.code : "unknown" }, "journl: revoke on disconnect failed");
    }
  }
  const row = await repo.findConnection(existing.id);
  return toView(row!);
}

/** Accounting software can't be cleared while JournL is linked: disconnect first. */
export async function assertSoftwareChangeAllowed(clientId: number, next: string) {
  if (next === "journl") return;
  const row = await repo.findConnectionByClient(clientId);
  if (row && (row.status === "connected" || row.status === "needs_reconnect")) {
    throw new AppError("VALIDATION_ERROR", "Disconnect JournL first", { fieldErrors: { accounting_software: ["Disconnect JournL first"] } });
  }
}
