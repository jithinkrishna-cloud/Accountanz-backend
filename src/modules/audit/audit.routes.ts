import { Router } from "express";
import { validate } from "../../middleware/validate.js";
import * as controller from "./audit.controller.js";
import { auditExportQuerySchema, auditListQuerySchema } from "./audit.validation.js";

export const auditRoutes = Router();

auditRoutes.get("/", validate({ query: auditListQuerySchema }), controller.list);
auditRoutes.get("/export", validate({ query: auditExportQuerySchema }), controller.exportCsv);
