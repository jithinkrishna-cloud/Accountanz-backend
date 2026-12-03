import { Router } from "express";
import { z } from "zod";
import { authenticate } from "../../middleware/authenticate.js";
import { idParam, validate } from "../../middleware/validate.js";
import { AppError } from "../../utils/app-error.js";
import { listMine, markAllRead, markRead, unreadCount } from "./inbox.service.js";

const listQuery = z.object({ before: z.coerce.number().int().positive().optional() });

/** The signed-in user's own notifications (any portal). Nothing here takes a user id: it is always req.user. */
export const inboxRoutes = Router();
inboxRoutes.use(authenticate);

inboxRoutes.get("/", validate({ query: listQuery }), async (req, res) => {
  res.json(await listMine(req.user!.id, res.locals.query.before ?? null));
});

inboxRoutes.get("/unread-count", async (req, res) => {
  res.json({ count: await unreadCount(req.user!.id) });
});

inboxRoutes.post("/read-all", async (req, res) => {
  await markAllRead(req.user!.id);
  res.status(204).end();
});

inboxRoutes.post("/:id/read", validate({ params: idParam }), async (req, res) => {
  if (!(await markRead(req.user!.id, res.locals.params.id))) throw AppError.notFound("Notification");
  res.status(204).end();
});
