import { randomUUID } from "node:crypto";
import { logger } from "../../utils/logger.js";
import { journlConfig } from "./journl.config.js";

/**
 * Read-only client for JournL's integration API (JOURNL_API_BASE_URL already ends in /integration/v1).
 *   POST /auth/token    grant_type=connection_code&code=...  |  grant_type=refresh_token&refresh_token=...
 *   POST /auth/revoke   token=<refresh token>                 -> { ok: true } whether or not the token was known
 *   GET  /companies...  Bearer access token
 * Errors come back as { error: { code, message, requestId } }. Nothing secret (client secret, codes,
 * tokens, response bodies) is ever logged.
 */

export class JournlError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly requestId: string | null = null,
    readonly retryAfterSec: number | null = null,
  ) {
    super(message);
    this.name = "JournlError";
  }
}

export interface TokenSet {
  accessToken: string;
  expiresIn: number;
  refreshToken: string;
  grantId: string;
  companies: string[];
}

/* ---------------- response types (mirror JournL's mappers) ---------------- */
interface JAudit {
  deleted: boolean;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface JCompany {
  id: string;
  name: string;
  code: string | null;
  gstin: string | null;
  stateId: number | string | null;
  baseCurrency: string;
  country: string | null;
  booksStartDate: string | null;
  fyStartMonth: number;
  timeZone: string;
  stockValuation: string | null;
}

export interface JAccountGroup extends JAudit {
  id: string;
  parentId: string | null;
  primaryId: string | null;
  code: string;
  name: string;
  nature: "asset" | "liability" | "income" | "expense" | null;
  sourceNature: string | null;
  isDefault: boolean;
}

export interface JAccount extends JAudit {
  id: string;
  code: string;
  name: string;
  groupId: string | null;
  gstin: string | null;
  pan: string | null;
  taxType: string | null;
  billWise: boolean;
  creditDays: number | null;
  isDefault: boolean;
  salesmanId: string | null;
  hsnCode: string | null;
  partySide: "customer" | "supplier" | null;
  /** Signed like ledAmount (negative = Dr). */
  opening: { ledAmount: string; date: string | null };
}

export interface JStockItem extends JAudit {
  id: string;
  code: string;
  name: string;
  stockGroupId: string | null;
  categoryId: string | null;
  categoryName: string | null;
  baseUnitId: string | null;
  altUnitId: string | null;
  denominator: string | null;
  conversion: string | null;
  kind: string;
  hsnCode: string | null;
  opening: { quantity: string; value: string };
}

/** GET /companies/:id/totals?asOf= (per ledger; credit positive; a ledger missing from trialBalance is 0). */
export interface JTotals {
  data: {
    asOf: string;
    trialBalance: { ledgerId: string; balance: string }[];
    debitTotal: string;
    creditTotal: string;
    lineCount: number;
    voucherCounts: { type: string; baseTypeId: string; vouchers: number }[];
    unbalancedVouchers: { voucherId: string; difference: string }[];
    outstanding: { receivable: string; receivableBills: number; payable: string; payableBills: number };
  };
}

/** GET /companies/:id/stock-valuation?asOf= */
export interface JStockValuation {
  data: {
    asOf: string;
    method: string;
    items: { stockId: string; quantity: string; value: string; rate: string | null }[];
  };
}

export interface JBillAllocation extends Partial<JAudit> {
  id: string;
  voucherId: string | null;
  voucherTypeId: string | null;
  voucherNo: string | null;
  ledgerId: string | null;
  billNo: string;
  entryType: string | null;
  /** Receivable negative. */
  amount: string;
  date: string | null;
  dueDate: string | null;
  branchId: string | null;
  isOpening: boolean;
}

export interface JVoucherLine {
  id: string;
  ledgerId: string | null;
  ledAmount: string;
  isTax: boolean;
  description: string | null;
  quantity: string | null;
  rate: string | null;
  taxableValue: string | null;
  taxPercent: string | null;
  taxAmount: string | null;
  salesmanId: string | null;
  branchId: string | null;
  hsnCode: string | null;
}

export interface JStockLine extends Partial<JAudit> {
  id: string;
  voucherId: string | null;
  stockId: string | null;
  voucherTypeId: string | null;
  date: string | null;
  quantity: string;
  rate: string | null;
  amount: string;
  unitId: string | null;
  kind: string;
  isStockIn: boolean | null;
  originalStockEntryId: string | null;
  branchId: string | null;
}

export interface JVoucher extends JAudit {
  id: string;
  number: string;
  voucherNo: string;
  invoiceNo: string | null;
  type: string;
  baseTypeId: string;
  voucherTypeId: string | null;
  typeName: string | null;
  date: string | null;
  accountId: string | null;
  salesmanId: string | null;
  salesmanName: string | null;
  branchId: string | null;
  totalAmount: string | null;
  narration: string | null;
  refNo: string | null;
  supplierBillNo: string | null;
  originalVoucherId: string | null;
  lines?: JVoucherLine[];
  stock?: JStockLine[];
  billAllocations?: JBillAllocation[];
}

/* ---------------- transport ---------------- */
const TIMEOUT_MS = 30_000;
const MAX_RETRY_WAIT_SEC = 60;

type Query = Record<string, string | number | undefined>;
type Init = Omit<RequestInit, "headers"> & { headers: Record<string, string> };

interface Envelope {
  error?: { code?: string; message?: string; requestId?: string };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function retryAfter(res: Response): number | null {
  const h = res.headers.get("retry-after");
  if (h === null) return null;
  const n = Number(h);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

async function send(path: string, init: Init): Promise<Response> {
  const { baseUrl } = journlConfig();
  const url = `${baseUrl.replace(/\/+$/, "")}${path}`;
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    const name = (e as { name?: string })?.name;
    if (name === "TimeoutError" || name === "AbortError") throw new JournlError("JournL timed out", 0, "timeout");
    throw new JournlError("Couldn't reach JournL", 0, "network");
  }
}

async function call<T>(path: string, init: Init): Promise<{ body: T; requestId: string | null }> {
  const sentId = randomUUID();
  const headers = { Accept: "application/json", ...init.headers, "X-Request-Id": sentId };
  const pathOnly = path.split("?")[0];

  let res = await send(path, { ...init, headers });
  if (res.status === 429) {
    const wait = Math.min(retryAfter(res) ?? 1, MAX_RETRY_WAIT_SEC);
    logger.warn({ path: pathOnly, status: 429, waitSec: wait }, "journl rate limited, retrying once");
    await res.body?.cancel().catch(() => {});
    await sleep(wait * 1000);
    res = await send(path, { ...init, headers });
  }

  const echoed = res.headers.get("x-request-id");
  const raw = (await res.json().catch(() => null)) as (Envelope & Record<string, unknown>) | null;

  if (!res.ok) {
    const env = raw?.error;
    const status = res.status;
    const code = status === 429 ? "rate_limited" : (env?.code ?? "bad_response");
    const rid = env?.requestId ?? echoed;
    logger.warn({ path: pathOnly, status, code, requestId: rid ?? sentId }, "journl request failed");
    throw new JournlError(env?.message ?? `JournL answered ${status}`, status, code, rid, retryAfter(res));
  }
  if (raw === null) {
    logger.warn({ path: pathOnly, status: res.status, requestId: echoed ?? sentId }, "journl sent an unreadable response");
    throw new JournlError("JournL sent an unreadable response", res.status, "bad_response", echoed);
  }
  logger.debug({ path: pathOnly, status: res.status, requestId: echoed ?? sentId }, "journl request ok");
  return { body: raw as T, requestId: echoed };
}

function clientAuth(): string {
  const { clientId, clientSecret } = journlConfig();
  // JournL percent-decodes both halves (RFC 6749 section 2.3.1).
  return `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString("base64")}`;
}

const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();
const FORM = { "Content-Type": "application/x-www-form-urlencoded" };

interface RawToken {
  access_token?: unknown;
  expires_in?: unknown;
  refresh_token?: unknown;
  grant_id?: unknown;
  companies?: unknown;
}

async function token(fields: Record<string, string>): Promise<TokenSet> {
  const { body } = await call<RawToken>("/auth/token", { method: "POST", headers: { ...FORM, Authorization: clientAuth() }, body: form(fields) });
  if (typeof body.access_token !== "string" || typeof body.refresh_token !== "string" || typeof body.grant_id !== "string" || !Array.isArray(body.companies)) {
    throw new JournlError("JournL sent an unexpected token response", 200, "bad_response");
  }
  return {
    accessToken: body.access_token,
    expiresIn: Number(body.expires_in),
    refreshToken: body.refresh_token,
    grantId: body.grant_id,
    companies: body.companies.map(String),
  };
}

export const exchangeCode = (code: string) => token({ grant_type: "connection_code", code });
export const refreshTokens = (refreshToken: string) => token({ grant_type: "refresh_token", refresh_token: refreshToken });

export async function revokeGrant(refreshToken: string): Promise<void> {
  await call("/auth/revoke", { method: "POST", headers: { ...FORM, Authorization: clientAuth() }, body: form({ token: refreshToken }) });
}

export async function journlGet<T>(accessToken: string, path: string, query?: Query): Promise<{ body: T; requestId: string | null }> {
  if (!path.startsWith("/companies")) throw new JournlError("Refusing to call a non-company JournL path", 0, "bad_request");
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) qs.set(k, String(v));
  const q = qs.toString();
  return call<T>(q ? `${path}?${q}` : path, { method: "GET", headers: { Authorization: `Bearer ${accessToken}` } });
}

/** Walks a paged list endpoint, yielding each page's rows until hasMore is false. */
export async function* journlPages<T>(accessToken: string, path: string, query?: Query): AsyncGenerator<T[]> {
  let cursor: string | undefined;
  for (;;) {
    const { body } = await journlGet<{ data: T[]; hasMore?: boolean; nextCursor?: string | null }>(accessToken, path, { ...query, cursor });
    yield body.data;
    if (!body.hasMore || !body.nextCursor) return;
    cursor = body.nextCursor;
  }
}
