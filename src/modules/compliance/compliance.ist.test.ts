import { afterEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ generateForClient: vi.fn() }));
vi.mock("./compliance.service.js", () => ({ generateForClient: m.generateForClient }));

const { fileSchema, requestDocumentsSchema } = await import("./compliance.validation.js");
const { defaultRequestDue } = await import("./compliance.documents.js");
const { refreshClientCompliance } = await import("./compliance.refresh.js");

/** 00:30 on 20 Dec in India is still 19 Dec on a UTC clock: compliance dates must follow India. */
const JUST_AFTER_MIDNIGHT_IST = new Date("2026-12-19T19:00:00Z");

afterEach(() => vi.useRealTimers());

describe("compliance dates follow India Standard Time", () => {
  it("accepts today's Indian date as the filing date just after midnight", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(JUST_AFTER_MIDNIGHT_IST);
    const r = fileSchema.safeParse({ filed_on: "2026-12-20", acknowledgement_no: "AA1234", proof_pending_reason: "Downloading" });
    expect(r.success).toBe(true);
    expect(fileSchema.safeParse({ filed_on: "2026-12-21", acknowledgement_no: "AA1234", proof_pending_reason: "x" }).success).toBe(false);
  });

  it("refuses yesterday (in India) as a document request due date", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(JUST_AFTER_MIDNIGHT_IST);
    expect(requestDocumentsSchema.safeParse({ description: "Sales register", due_date: "2026-12-19" }).success).toBe(false);
    expect(requestDocumentsSchema.safeParse({ description: "Sales register", due_date: "2026-12-20" }).success).toBe(true);
  });

  it("treats a filing due on the Indian today as due today", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(JUST_AFTER_MIDNIGHT_IST);
    expect(defaultRequestDue("2026-12-20")).toBe("2026-12-20");
  });
});

describe("refreshClientCompliance", () => {
  it("never fails the save that triggered it, and still refreshes the other clients", async () => {
    m.generateForClient.mockReset();
    m.generateForClient.mockRejectedValueOnce(new Error("database went away")).mockResolvedValueOnce(3);
    await expect(refreshClientCompliance(7, 8)).resolves.toBeUndefined();
    expect(m.generateForClient.mock.calls).toEqual([[7], [8]]);
  });

  it("refreshes each client once and ignores missing ids", async () => {
    m.generateForClient.mockReset();
    m.generateForClient.mockResolvedValue(0);
    await refreshClientCompliance(5, null, 5, undefined, 0);
    expect(m.generateForClient.mock.calls).toEqual([[5]]);
  });
});
