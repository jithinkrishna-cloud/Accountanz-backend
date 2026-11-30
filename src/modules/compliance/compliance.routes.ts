import { Router, type Request, type Response } from "express";
import { idParam, validate, type IdParam } from "../../middleware/validate.js";
import * as service from "./compliance.service.js";
import { fileSchema, filingListQuerySchema, filingUpdateSchema, settingsSchema, type FileInput, type FilingListQuery, type FilingUpdateInput, type SettingsInput } from "./compliance.validation.js";

/** Mounted at /api/admin/compliance and /api/team/compliance; the service applies each user's client access. */
export const complianceRoutes = Router();

const id = (res: Response) => (res.locals.params as IdParam).id;

complianceRoutes.get("/", validate({ query: filingListQuerySchema }), async (req: Request, res: Response) => {
  res.json(await service.listFilings(req.user!, res.locals.query as FilingListQuery));
});
complianceRoutes.get("/clients/:id/settings", validate({ params: idParam }), async (req, res) => {
  res.json(await service.getClientSettings(req.user!, id(res)));
});
complianceRoutes.put("/clients/:id/settings", validate({ params: idParam, body: settingsSchema }), async (req, res) => {
  res.json(await service.saveClientSettings(req.user!, id(res), req.body as SettingsInput));
});
complianceRoutes.get("/:id", validate({ params: idParam }), async (req, res) => {
  res.json(await service.getFiling(req.user!, id(res)));
});
complianceRoutes.patch("/:id", validate({ params: idParam, body: filingUpdateSchema }), async (req, res) => {
  res.json(await service.updateFiling(req.user!, id(res), req.body as FilingUpdateInput));
});
complianceRoutes.post("/:id/file", validate({ params: idParam, body: fileSchema }), async (req, res) => {
  res.json(await service.fileFiling(req.user!, id(res), req.body as FileInput));
});
