import type { RequestHandler } from "express";

export const rawJson = (req: any, _res: any, buf: Buffer) => {
  req.rawBody = buf.toString("utf8");
};
