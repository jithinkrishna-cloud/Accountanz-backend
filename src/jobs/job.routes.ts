import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { validate } from "../middleware/validate.js";
import { recordAudit } from "../modules/audit/audit.service.js";
import { AppError } from "../utils/app-error.js";
import { listJobs, runSoon } from "./job.repository.js";

/** What each recurring job does, in words (unknown kinds show their key). */
export const JOB_LABELS: Record<string, string> = {
  compliance: "Compliance filings, compliance reminders and document-request reminders",
  notifications: "Overdue task notices and notification clean-up",
  "meeting-reminders": "Meeting reminders (10 minutes before)",
  "meeting-rooms": "Video rooms for upcoming meetings",
  "meeting-recordings-purge": "Expired meeting recordings clean-up",
  ocr: "Invoice reading (OCR) queue",
  housekeeping: "Old job, email delivery and workflow records clean-up",
  "workflow-events": "Workflow rules: events to runs",
  "workflow-dates": "Workflow rules: daily due-date check (08:00 IST)",
  "workflow-run": "Workflow rule run",
};

/** A job is "late" when it should have run more than a minute ago (no server running it, or it's stuck). */
async function list(_req: Request, res: Response) {
  const rows = await listJobs();
  const now = Date.now();
  res.json({
    items: rows.map((r) => {
      const dueAgo = now - Date.parse(`${r.run_at.replace(" ", "T")}Z`);
      return {
        ...r,
        label: JOB_LABELS[r.kind] ?? r.kind,
        health: r.status === "dead" ? "dead" : r.consecutive_failures > 0 ? "failing" : r.status === "pending" && dueAgo > 60_000 ? "late" : "ok",
      };
    }),
  });
}

const keyParam = z.object({ key: z.string().min(1).max(191) });

async function runNow(req: Request, res: Response) {
  const { key } = res.locals.params as z.infer<typeof keyParam>;
  if (!(await runSoon(key))) throw AppError.notFound("Job");
  await recordAudit(req.user!, { action: "Background job run requested", entityType: "Job", entityId: key, details: JOB_LABELS[key] ?? key });
  res.status(202).json({ ok: true });
}

export const jobRoutes = Router();
jobRoutes.get("/", list);
jobRoutes.post("/:key/run", validate({ params: keyParam }), runNow);
