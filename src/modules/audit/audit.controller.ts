import type { Request, Response } from "express";
import { exportAuditLogs } from "./audit.export.js";
import { listAuditLogs } from "./audit.repository.js";
import type { AuditFilters, AuditListQuery } from "./audit.validation.js";

export async function list(_req: Request, res: Response) {
  res.json(await listAuditLogs(res.locals.query as AuditListQuery));
}

export async function exportCsv(req: Request, res: Response) {
  const { csv, name } = await exportAuditLogs(req.user!, res.locals.query as AuditFilters);
  res.setHeader("Cache-Control", "private, no-store");
  res.attachment(name);
  res.type("text/csv").send(csv);
}
