import { Router } from "express";
import { idParam, validate } from "../../middleware/validate.js";
import { meetingListQuerySchema } from "../communication/communication.validation.js";
import * as c from "./meeting.controller.js";

export const meetingRoutes = Router();
meetingRoutes.get("/", validate({ query: meetingListQuerySchema }), c.list);
meetingRoutes.get("/join-token/:token", c.resolveJoinToken);
meetingRoutes.get("/:id", validate({ params: idParam }), c.get);
meetingRoutes.post("/:id/join", validate({ params: idParam }), c.join);
meetingRoutes.post("/:id/recording/sync", validate({ params: idParam }), c.syncRecording);
