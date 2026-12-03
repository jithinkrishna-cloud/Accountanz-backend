import { describe, expect, it } from "vitest";
import { registerComplianceJobs } from "../modules/compliance/compliance.service.js";
import { registerMeetingJobs } from "../modules/meetings/meeting.service.js";
import { registerNotificationJobs } from "../modules/notifications/inbox.service.js";
import { registerOcrJobs } from "../modules/ocr/ocr.service.js";
import { ocrConfigured } from "../modules/ocr/ocr.client.js";
import { streamEnabled } from "../modules/meetings/stream/stream.service.js";
import { JobRunner } from "./job-runner.js";

/** The jobs that used to be setInterval timers keep exactly the same cadence on the job table. */
describe("migrated background jobs keep their timing", () => {
  const runner = new JobRunner({ workerId: "schedule-test" });
  registerOcrJobs(runner);
  registerComplianceJobs(runner);
  registerMeetingJobs(runner);
  registerNotificationJobs(runner);
  const every = Object.fromEntries(runner.schedule().map((s) => [s.kind, s.everySeconds]));

  it("matches the old timers", () => {
    expect(every.compliance).toBe(6 * 60 * 60); // was setInterval(6 h), first run 2 s after start
    expect(every.notifications).toBe(60 * 60); // was setInterval(1 h), first run 5 s after start
    expect(every["meeting-reminders"]).toBe(60); // was setInterval(1 min)
    if (streamEnabled()) {
      expect(every["meeting-rooms"]).toBe(5 * 60);
      expect(every["meeting-recordings-purge"]).toBe(6 * 60 * 60);
    } else {
      expect(every["meeting-rooms"]).toBeUndefined(); // as before: only with Stream configured
    }
    if (ocrConfigured()) expect(every.ocr).toBe(10);
    else expect(every.ocr).toBeUndefined(); // as before: only with OCR configured
  });

  it("first runs come as soon after start as before", () => {
    const first = Object.fromEntries(runner.schedule().map((s) => [s.kind, s.firstDelaySeconds]));
    expect(first.compliance).toBe(2);
    expect(first.notifications).toBe(5);
    expect(first["meeting-reminders"]).toBe(60);
  });
});
