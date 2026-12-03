import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { env, journlTokenKeySchema } from "../../config/env.js";
import { journlConfig, journlConfigured } from "./journl.config.js";

const KEYS = ["JOURNL_API_BASE_URL", "JOURNL_CLIENT_ID", "JOURNL_CLIENT_SECRET", "JOURNL_TOKEN_KEY"] as const;
const full = {
  JOURNL_API_BASE_URL: "https://journl.example.com/integration/v1",
  JOURNL_CLIENT_ID: "cid",
  JOURNL_CLIENT_SECRET: "secret",
  JOURNL_TOKEN_KEY: Buffer.alloc(32, 1).toString("base64"),
};

const mut = env as unknown as Record<string, string | undefined>;

describe("journl config", () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of KEYS) saved[k] = mut[k];
    Object.assign(env, full);
  });
  afterEach(() => {
    for (const k of KEYS) mut[k] = saved[k];
  });

  it("is configured when all four values are set", () => {
    expect(journlConfigured()).toBe(true);
    expect(journlConfig()).toEqual({
      baseUrl: full.JOURNL_API_BASE_URL,
      clientId: "cid",
      clientSecret: "secret",
      tokenKey: full.JOURNL_TOKEN_KEY,
    });
  });

  it.each(KEYS)("is not configured when %s is missing", (key) => {
    mut[key] = undefined;
    expect(journlConfigured()).toBe(false);
    expect(() => journlConfig()).toThrowError(expect.objectContaining({ status: 503, message: "JournL isn't configured" }));
  });

  it("requires the token key to be base64 of exactly 32 bytes", () => {
    expect(journlTokenKeySchema.safeParse("short").success).toBe(false);
    expect(journlTokenKeySchema.safeParse(Buffer.alloc(31).toString("base64")).success).toBe(false);
    expect(journlTokenKeySchema.safeParse(Buffer.alloc(33).toString("base64")).success).toBe(false);
    expect(journlTokenKeySchema.safeParse(full.JOURNL_TOKEN_KEY).success).toBe(true);
  });
});
