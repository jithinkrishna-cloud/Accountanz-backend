import type { Request, Response } from "express";
import type { IdParam } from "../../middleware/validate.js";
import * as service from "./payout.service.js";
import type { HistoryQuery, MarkPaidInput, MinimumInput, RejectInput } from "./payout.validation.js";

const idOf = (res: Response) => (res.locals.params as IdParam).id;

export async function list(_req: Request, res: Response) {
  res.json(await service.getPayouts((res.locals.query as HistoryQuery).user_id));
}

export async function approve(req: Request, res: Response) {
  await service.approve(req.user!, idOf(res));
  res.status(204).end();
}

export async function markPaid(req: Request, res: Response) {
  await service.markPaid(req.user!, idOf(res), (req.body as MarkPaidInput).reference);
  res.status(204).end();
}

export async function reject(req: Request, res: Response) {
  await service.reject(req.user!, idOf(res), (req.body as RejectInput).reason);
  res.status(204).end();
}

export async function setMinimum(req: Request, res: Response) {
  await service.setMinimum(req.user!, (req.body as MinimumInput).amount);
  res.status(204).end();
}
