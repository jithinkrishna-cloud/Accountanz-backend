import { describe, expect, it } from "vitest";
import { crNumber, crNumberSql, requestLabel } from "./cr.js";

describe("CR numbers", () => {
  it("are derived from the request id, starting at CR-10001", () => {
    expect(crNumber(1)).toBe("CR-10001");
    expect(crNumber(42)).toBe("CR-10042");
    expect(crNumber(123456)).toBe("CR-133456");
  });
  it("name a request the same way everywhere", () => {
    expect(requestLabel(42, "Bank statements")).toBe("CR-10042 · Bank statements");
    expect(crNumberSql("r.id")).toBe("CONCAT('CR-', r.id + 10000)");
  });
});
