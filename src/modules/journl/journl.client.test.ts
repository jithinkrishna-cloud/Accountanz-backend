import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "../../config/env.js";
import { logger } from "../../utils/logger.js";
import { JournlError, exchangeCode, journlGet, journlPages, refreshTokens, revokeGrant } from "./journl.client.js";

const KEYS = ["JOURNL_API_BASE_URL", "JOURNL_CLIENT_ID", "JOURNL_CLIENT_SECRET", "JOURNL_TOKEN_KEY"] as const;
const mut = env as unknown as Record<string, string | undefined>;
const SECRET = "s3cret-value";
const tokenBody = {
  access_token: "ACCESS-TOKEN-1",
  token_type: "Bearer",
  expires_in: 900,
  refresh_token: "REFRESH-TOKEN-1",
  scope: "read",
  grant_id: "g-1",
  companies: [12, 34],
};

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

describe("journl client", () => {
  const saved: Record<string, string | undefined> = {};
  const fetchMock = vi.fn();
  beforeEach(() => {
    for (const k of KEYS) saved[k] = mut[k];
    Object.assign(env, {
      JOURNL_API_BASE_URL: "https://journl.example.com/integration/v1",
      JOURNL_CLIENT_ID: "cid",
      JOURNL_CLIENT_SECRET: SECRET,
      JOURNL_TOKEN_KEY: Buffer.alloc(32, 1).toString("base64"),
    });
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    for (const k of KEYS) mut[k] = saved[k];
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("exchangeCode sends Basic auth and grant_type=connection_code", async () => {
    fetchMock.mockResolvedValueOnce(json(200, tokenBody));
    const t = await exchangeCode("BPC-1");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://journl.example.com/integration/v1/auth/token");
    expect(init.headers.Authorization).toBe(`Basic ${Buffer.from(`cid:${SECRET}`).toString("base64")}`);
    expect(String(init.body)).toBe("grant_type=connection_code&code=BPC-1");
    expect(t).toEqual({ accessToken: "ACCESS-TOKEN-1", expiresIn: 900, refreshToken: "REFRESH-TOKEN-1", grantId: "g-1", companies: ["12", "34"] });
  });

  it("refreshTokens and revokeGrant use the right bodies", async () => {
    fetchMock.mockResolvedValueOnce(json(200, tokenBody)).mockResolvedValueOnce(json(200, { ok: true }));
    await refreshTokens("RT");
    await revokeGrant("RT");
    expect(String(fetchMock.mock.calls[0][1].body)).toBe("grant_type=refresh_token&refresh_token=RT");
    expect(fetchMock.mock.calls[1][0]).toBe("https://journl.example.com/integration/v1/auth/revoke");
    expect(String(fetchMock.mock.calls[1][1].body)).toBe("token=RT");
  });

  it("maps the error envelope", async () => {
    fetchMock.mockResolvedValueOnce(json(400, { error: { code: "invalid_grant", message: "x", requestId: "r1" } }));
    await expect(exchangeCode("BPC-1")).rejects.toMatchObject({ name: "JournlError", status: 400, code: "invalid_grant", requestId: "r1" });
    fetchMock.mockResolvedValueOnce(new Response("<html>bad gateway</html>", { status: 502 }));
    await expect(exchangeCode("BPC-1")).rejects.toMatchObject({ status: 502, code: "bad_response" });
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
    await expect(exchangeCode("BPC-1")).rejects.toMatchObject({ code: "network" });
    fetchMock.mockRejectedValueOnce(Object.assign(new Error("t"), { name: "TimeoutError" }));
    await expect(exchangeCode("BPC-1")).rejects.toMatchObject({ code: "timeout" });
    expect(new JournlError("m", 1, "c")).toBeInstanceOf(Error);
  });

  it("retries a 429 once", async () => {
    fetchMock.mockResolvedValueOnce(json(429, { error: { code: "rate_limited", message: "slow" } }, { "Retry-After": "0" })).mockResolvedValueOnce(json(200, { data: [] }));
    await expect(journlGet("tok", "/companies")).resolves.toMatchObject({ body: { data: [] } });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fetchMock.mockReset();
    fetchMock.mockResolvedValue(json(429, { error: { code: "whatever", message: "slow" } }, { "Retry-After": "0" }));
    await expect(journlGet("tok", "/companies")).rejects.toMatchObject({ status: 429, code: "rate_limited" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("journlGet sends bearer, query, request id and captures the echoed id", async () => {
    fetchMock.mockResolvedValueOnce(json(200, { data: 1 }, { "X-Request-Id": "echo-1" }));
    const r = await journlGet<{ data: number }>("tok", "/companies/5/totals", { asOf: "2026-01-01", skip: undefined, limit: 3 });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://journl.example.com/integration/v1/companies/5/totals?asOf=2026-01-01&limit=3");
    expect(init.headers.Authorization).toBe("Bearer tok");
    expect(init.headers["X-Request-Id"]).toBeTruthy();
    expect(r.requestId).toBe("echo-1");
  });

  it("journlPages follows cursors", async () => {
    fetchMock
      .mockResolvedValueOnce(json(200, { data: [1], hasMore: true, nextCursor: "c" }))
      .mockResolvedValueOnce(json(200, { data: [2], hasMore: false }));
    const pages: number[][] = [];
    for await (const p of journlPages<number>("tok", "/companies/5/accounts")) pages.push(p);
    expect(pages).toEqual([[1], [2]]);
    expect(String(fetchMock.mock.calls[1][0])).toContain("cursor=c");
    expect(String(fetchMock.mock.calls[0][0])).not.toContain("cursor");
  });

  it("never logs secrets", async () => {
    const spies = (["debug", "info", "warn", "error"] as const).map((l) => vi.spyOn(logger, l).mockImplementation((() => {}) as never));
    fetchMock
      .mockResolvedValueOnce(json(200, tokenBody))
      .mockResolvedValueOnce(json(400, { error: { code: "invalid_grant", message: "bad BPC-1 REFRESH-TOKEN-1", requestId: "r" } }))
      .mockResolvedValueOnce(json(200, { data: [] }));
    await exchangeCode("BPC-1");
    await refreshTokens("REFRESH-TOKEN-1").catch(() => {});
    await journlGet("ACCESS-TOKEN-1", "/companies");
    const logged = JSON.stringify(spies.flatMap((s) => s.mock.calls));
    for (const secret of [SECRET, "BPC-1", "ACCESS-TOKEN-1", "REFRESH-TOKEN-1"]) expect(logged).not.toContain(secret);
  });

  it("refuses non-company paths", async () => {
    await expect(journlGet("t", "/grants")).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
