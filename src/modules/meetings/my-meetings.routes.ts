import { Router } from "express";
import { authenticate } from "../../middleware/authenticate.js";
import * as repo from "./meeting.repository.js";
import { resolveJoinToken } from "./meeting.service.js";

/** How far ahead "starting soon" looks. The browser alerts at 10 minutes; the extra margin covers its polling gap. */
const SOON_MINUTES = 15;

/**
 * The signed-in user's own meetings that start soon or are live, for every portal. The web app polls this to show
 * "meeting starting" alerts (in-app toast + browser notification). Only meetings they organise or are invited to.
 */
export const myMeetingsRoutes = Router();
myMeetingsRoutes.use(authenticate);

myMeetingsRoutes.get("/soon", async (req, res) => {
  res.json({ items: await repo.meetingsStartingSoon(req.user!.id, req.user!.email, SOON_MINUTES) });
});

/** The invitation link (`/join/<token>`) for anyone signed in: the meeting and the portal whose room page to open. */
myMeetingsRoutes.get("/join-token/:token", async (req, res) => {
  res.json(await resolveJoinToken(req.user!, String(req.params.token)));
});
