import { Router } from "express";
import { z } from "zod";
import { env } from "../../config/env.js";
import { authenticate } from "../../middleware/authenticate.js";
import { validate } from "../../middleware/validate.js";
import { pushEnabled, removeSubscription, saveSubscription } from "./push.service.js";

const subscriptionSchema = z.object({
  endpoint: z.url().max(700),
  keys: z.object({ p256dh: z.string().min(1).max(200), auth: z.string().min(1).max(100) }),
});
const unsubscribeSchema = z.object({ endpoint: z.url().max(700) });

/** The signed-in user's browsers for Web Push (any portal). */
export const pushRoutes = Router();
pushRoutes.use(authenticate);

/** The VAPID public key the browser subscribes with; null = Web Push isn't set up on this server. */
pushRoutes.get("/public-key", (_req, res) => {
  res.json({ publicKey: pushEnabled() ? env.VAPID_PUBLIC_KEY : null });
});

pushRoutes.post("/subscriptions", validate({ body: subscriptionSchema }), async (req, res) => {
  await saveSubscription(req.user!.id, req.body, req.get("user-agent") ?? null);
  res.status(204).end();
});

pushRoutes.post("/subscriptions/remove", validate({ body: unsubscribeSchema }), async (req, res) => {
  await removeSubscription(req.user!.id, req.body.endpoint);
  res.status(204).end();
});
