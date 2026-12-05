import type { Request, Response } from "express";
import type { IdParam } from "../../middleware/validate.js";
import * as service from "./journl.connection.service.js";
import * as results from "./journl.results.js";
import * as staff from "./journl.staff.service.js";
import type { CommentaryBody, ConnectBody, ResultParams, SummaryQuery, VouchersQuery } from "./journl.validation.js";

export async function adminGetConnection(_req: Request, res: Response) {
  res.json(await service.connectionView((res.locals.params as IdParam).id));
}

export async function adminConnect(req: Request, res: Response) {
  const { code } = req.body as ConnectBody;
  res.json(await service.connectWithCode(req.user!, (res.locals.params as IdParam).id, code, "staff"));
}

export async function adminDisconnect(req: Request, res: Response) {
  res.json(await service.disconnect(req.user!, (res.locals.params as IdParam).id, "staff"));
}

/* ---------------- staff (team and admin): figures, refresh, drill-down, results ---------------- */

const clientId = (res: Response) => (res.locals.params as IdParam).id;

export const staffSummary = async (req: Request, res: Response) => void res.json(await staff.staffSummary(req.user!, clientId(res), (res.locals.query as SummaryQuery).month));
export const staffRefresh = async (req: Request, res: Response) => void res.status(202).json(await staff.requestRefresh(req.user!, clientId(res)));
export async function staffVouchers(req: Request, res: Response) {
  const q = res.locals.query as VouchersQuery;
  res.json(await staff.ledgerVouchers(req.user!, clientId(res), q.month, q.ledgerId, q.cursor));
}
export async function staffResult(req: Request, res: Response) {
  const p = res.locals.params as ResultParams;
  res.json(await results.resultForStaff(req.user!, p.id, p.month));
}
export async function staffSaveCommentary(req: Request, res: Response) {
  const p = res.locals.params as ResultParams;
  res.json(await results.saveCommentary(req.user!, p.id, p.month, (req.body as CommentaryBody).commentary));
}
export async function staffPublish(req: Request, res: Response) {
  const p = res.locals.params as ResultParams;
  res.json(await results.publish(req.user!, p.id, p.month));
}
export async function staffWithdraw(req: Request, res: Response) {
  const p = res.locals.params as ResultParams;
  res.json(await results.withdraw(req.user!, p.id, p.month));
}
