import { createApp } from "./app.js";
import { env } from "./config/env.js";
import { pool } from "./database/connection.js";
import { registerHousekeepingJobs } from "./jobs/housekeeping.js";
import { jobRunner } from "./jobs/job-runner.js";
import { registerJournlJobs } from "./modules/journl/journl.job.js";
import { registerComplianceJobs } from "./modules/compliance/compliance.service.js";
import { registerStaffJobs } from "./modules/staff/staff.leave.js";
import { registerMeetingJobs } from "./modules/meetings/meeting.service.js";
import { registerNotificationJobs } from "./modules/notifications/inbox.service.js";
import { registerOcrJobs } from "./modules/ocr/ocr.service.js";
import { registerWorkflowJobs } from "./modules/workflows/workflow.engine.js";
import { logger } from "./utils/logger.js";

// Background jobs run from the jobs table: each runs on one server at a time, however many servers there are.
registerOcrJobs(jobRunner);
registerComplianceJobs(jobRunner);
registerJournlJobs(jobRunner);
registerStaffJobs(jobRunner);
registerMeetingJobs(jobRunner);
registerNotificationJobs(jobRunner);
registerWorkflowJobs(jobRunner);
registerHousekeepingJobs(jobRunner);

const server = createApp().listen(env.PORT, () => {
  logger.info(`Accountanz API listening on http://localhost:${env.PORT}`);
  jobRunner.start().catch((err: unknown) => logger.error({ err }, "Job runner didn't start"));
});

async function shutdown(signal: string) {
  logger.info(`${signal} received, shutting down`);
  // Let running jobs finish briefly; anything still running is taken over by another server after its lease.
  await jobRunner.stop(5_000);
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("unhandledRejection", (reason) => logger.error({ reason }, "Unhandled promise rejection"));
