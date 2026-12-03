import { logger } from "../utils/logger.js";
import { type JobRunner, runSteps } from "./job-runner.js";
import { purgeFinishedJobs, purgeOldDeliveries } from "./job.repository.js";
import { purgeWorkflowHistory } from "../modules/workflows/workflow.engine.js";

/**
 * Daily: delete finished one-off jobs after 30 days, email delivery records after 400 days, and workflow history
 * (runs after 12 months, decision D5; processed events after 30 days).
 */
export function registerHousekeepingJobs(runner: JobRunner) {
  runner.recurring("housekeeping", {
    everySeconds: 24 * 60 * 60,
    firstDelaySeconds: 60,
    run: () =>
      runSteps([
        ["Finished jobs clean-up", async () => { const n = await purgeFinishedJobs(); if (n) logger.info({ count: n }, "Finished jobs deleted"); }],
        ["Email delivery records clean-up", async () => { const n = await purgeOldDeliveries(); if (n) logger.info({ count: n }, "Old email delivery records deleted"); }],
        ["Workflow history clean-up", async () => { const n = await purgeWorkflowHistory(); if (n) logger.info({ count: n }, "Old workflow records deleted"); }],
      ]),
  });
}
