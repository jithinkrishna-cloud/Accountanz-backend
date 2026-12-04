import { Router, type Request, type Response } from "express";
import { validate } from "../../middleware/validate.js";
import type { ClientContext } from "../client-portal/client-portal.types.js";
import * as s from "./signup.service.js";
import { choosePackageSchema, paySchema, signupAnswersSchema, talkToUsSchema, type SignupAnswers } from "./signup.validation.js";

const ctx = (res: Response) => res.locals.client as ClientContext;

/** Mounted at /api/app/signup (client owners): the self-serve signup wizard after step 1. */
export const signupRoutes = Router();

signupRoutes.get("/", async (_req: Request, res: Response) => {
  res.json(await s.getSignup(ctx(res)));
});
signupRoutes.put("/", validate({ body: signupAnswersSchema }), async (req: Request, res: Response) => {
  res.json(await s.saveAnswers(req.user!, ctx(res), req.body as SignupAnswers));
});
signupRoutes.put("/package", validate({ body: choosePackageSchema }), async (req: Request, res: Response) => {
  res.json(await s.choosePackage(req.user!, ctx(res), (req.body as { package_id: number }).package_id));
});
signupRoutes.post("/pay", validate({ body: paySchema }), async (req: Request, res: Response) => {
  res.json(await s.pay(req.user!, ctx(res)));
});
signupRoutes.post("/talk-to-us", validate({ body: talkToUsSchema }), async (req: Request, res: Response) => {
  res.json(await s.talkToUs(req.user!, ctx(res), (req.body as { message?: string | null }).message));
});
signupRoutes.post("/finish", async (req: Request, res: Response) => {
  res.json(await s.finish(req.user!, ctx(res)));
});
