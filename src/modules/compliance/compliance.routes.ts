import { Router, type Request, type Response } from "express";
import { idParam, validate, type IdParam } from "../../middleware/validate.js";
import { singleFile } from "../../middleware/upload.js";
import * as service from "./compliance.service.js";
import { AppError } from "../../utils/app-error.js";
import { closeStaleSchema, fileSchema, filingListQuerySchema, filingUpdateSchema, requestDocumentsSchema, settingsSchema, type CloseStaleInput, type FileInput, type FilingListQuery, type FilingUpdateInput, type RequestDocumentsInput, type SettingsInput } from "./compliance.validation.js";

/** Proof of filing: acknowledgement PDF, challan or screenshot. */
export const proofUpload = () => singleFile("file", { maxMb: 10, extensions: ["pdf", "png", "jpg", "jpeg", "webp"], label: "Proof" });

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
complianceRoutes.post("/clients/:id/close-stale", validate({ params: idParam, body: closeStaleSchema }), async (req, res) => {
  res.json(await service.closeStaleFilings(req.user!, id(res), req.body as CloseStaleInput));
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
complianceRoutes.post("/:id/request", validate({ params: idParam, body: requestDocumentsSchema }), async (req, res) => {
  res.json(await service.requestDocuments(req.user!, id(res), req.body as RequestDocumentsInput));
});
complianceRoutes.post("/:id/proof", validate({ params: idParam }), proofUpload(), async (req, res) => {
  if (!req.file) throw new AppError("VALIDATION_ERROR", "Choose a file");
  res.json(await service.addProof(req.user!, id(res), req.file));
});
