import { Router } from "express";
import type { Request, Response } from "express";
import { idParam, validate, type IdParam } from "../../middleware/validate.js";
import * as service from "./earnings.service.js";

export const earningsRoutes = Router();

earningsRoutes.get("/", async (req: Request, res: Response) => {
  res.json(await service.getMyEarnings(req.user!.id));
});

earningsRoutes.post("/request", async (req: Request, res: Response) => {
  res.status(201).json(await service.requestPayout(req.user!));
});

earningsRoutes.post("/:id/withdraw", validate({ params: idParam }), async (req: Request, res: Response) => {
  await service.withdrawRequest(req.user!, (res.locals.params as IdParam).id);
  res.status(204).end();
});
