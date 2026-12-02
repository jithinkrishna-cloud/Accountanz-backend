import { Router } from "express";
import { z } from "zod";
import { authenticate } from "../../middleware/authenticate.js";
import { validate } from "../../middleware/validate.js";
import { meetingLinkSchema } from "../communication/communication.validation.js";
import * as repo from "./meeting.repository.js";

/**
 * The signed-in user's default meeting link, for every portal (client, accountant, admin).
 * It pre-fills the link when they request or schedule a meeting; null = Accountanz's built-in video room.
 */
export const myMeetingLinkRoutes = Router();
myMeetingLinkRoutes.use(authenticate);

const bodySchema = z.object({ default_meeting_link: meetingLinkSchema });

myMeetingLinkRoutes.get("/", async (req, res) => void res.json({ default_meeting_link: await repo.defaultMeetingLink(req.user!.id) }));

myMeetingLinkRoutes.put("/", validate({ body: bodySchema }), async (req, res) => {
  const { default_meeting_link } = req.body as z.infer<typeof bodySchema>;
  await repo.setDefaultMeetingLink(req.user!.id, default_meeting_link);
  res.json({ default_meeting_link });
});
