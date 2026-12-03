import { createApp } from "./app.js";
import { env } from "./config/env.js";
import { pool } from "./database/connection.js";
import { startOcrWorker, stopOcrWorker } from "./modules/ocr/ocr.service.js";
import { startComplianceJob, stopComplianceJob } from "./modules/compliance/compliance.service.js";
import { startMeetingRoomJob, stopMeetingRoomJob } from "./modules/meetings/meeting.service.js";
import { startNotificationJob, stopNotificationJob } from "./modules/notifications/inbox.service.js";
import { logger } from "./utils/logger.js";

const server = createApp().listen(env.PORT, () => {
  logger.info(`Accountanz API listening on http://localhost:${env.PORT}`);
  startOcrWorker();
  startComplianceJob();
  startMeetingRoomJob();
  startNotificationJob();
});

async function shutdown(signal: string) {
  logger.info(`${signal} received, shutting down`);
  stopOcrWorker();
  stopComplianceJob();
  stopMeetingRoomJob();
  stopNotificationJob();
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("unhandledRejection", (reason) => logger.error({ reason }, "Unhandled promise rejection"));
