import { Router, type Request, type Response } from "express";
import { idParam, validate, type IdParam } from "../../middleware/validate.js";
import * as service from "./timesheet.service.js";
import {
  createEntrySchema,
  effortQuerySchema,
  loggableTasksQuerySchema,
  updateEntrySchema,
  weekQuerySchema,
  type CreateEntryInput,
  type EffortQuery,
  type UpdateEntryInput,
  type WeekQuery,
} from "./timesheet.validation.js";

const idOf = (res: Response) => (res.locals.params as IdParam).id;

const week = async (req: Request, res: Response) => {
  res.json(await service.getWeek(req.user!, res.locals.query as WeekQuery));
};

/** Accountant portal: /api/team/timesheet. Each person sees and changes only their own time. */
export const teamTimesheetRoutes = Router();

teamTimesheetRoutes.get("/week", validate({ query: weekQuerySchema }), week);
teamTimesheetRoutes.get("/tasks", validate({ query: loggableTasksQuerySchema }), async (req, res) => {
  res.json({ items: await service.loggableTasks(req.user!, (res.locals.query as { q?: string }).q) });
});
teamTimesheetRoutes.post("/entries", validate({ body: createEntrySchema }), async (req, res) => {
  await service.createEntry(req.user!, req.body as CreateEntryInput);
  res.status(204).end();
});
teamTimesheetRoutes.patch("/entries/:id", validate({ params: idParam, body: updateEntrySchema }), async (req, res) => {
  await service.updateEntry(req.user!, idOf(res), req.body as UpdateEntryInput);
  res.status(204).end();
});
teamTimesheetRoutes.delete("/entries/:id", validate({ params: idParam }), async (req, res) => {
  await service.deleteEntry(req.user!, idOf(res));
  res.status(204).end();
});

/** Admin portal: /api/admin/timesheets. Anyone's week (read-only), and effort by client. */
export const adminTimesheetRoutes = Router();

adminTimesheetRoutes.get("/week", validate({ query: weekQuerySchema }), week);
adminTimesheetRoutes.get("/people", validate({ query: weekQuerySchema }), async (_req, res) => {
  res.json({ items: await service.listPeople((res.locals.query as WeekQuery).week) });
});
adminTimesheetRoutes.get("/effort", validate({ query: effortQuerySchema }), async (_req, res) => {
  res.json(await service.effortByClient(res.locals.query as EffortQuery));
});
