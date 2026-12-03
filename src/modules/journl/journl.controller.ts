import type { Request, Response } from "express";
import type { IdParam } from "../../middleware/validate.js";
import * as service from "./journl.connection.service.js";
import type { ConnectBody } from "./journl.validation.js";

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
