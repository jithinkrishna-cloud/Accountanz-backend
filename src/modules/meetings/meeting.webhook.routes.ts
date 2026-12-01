import { Router } from "express";
import express from "express";
import { rawJson } from "./stream/stream-webhook.middleware.js";
import { webhook } from "./meeting.controller.js";

export const meetingWebhookRoutes = Router();
meetingWebhookRoutes.post("/webhook", express.json({ verify: rawJson as any }), webhook);
