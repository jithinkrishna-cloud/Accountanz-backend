import { Router, type RequestHandler } from "express";
import { requestMessageSchema } from "../documents/document.validation.js";
import { authenticate } from "../../middleware/authenticate.js";
import { authorize } from "../../middleware/authorize.js";
import { documentUpload, multipartFields } from "../../middleware/upload.js";
import { idParam, validate, type IdParam } from "../../middleware/validate.js";
import * as packageChanges from "../package-changes/package-change.service.js";
import { packageChangeRequestSchema } from "../package-changes/package-change.validation.js";
import type { ClientContext } from "./client-portal.types.js";
import { CLIENT_ROLES } from "../../types/auth.types.js";
import * as c from "./client-portal.controller.js";
import { requireContext } from "./client-portal.service.js";
import { exploreRoutes } from "../accountant-requests/accountant-request.routes.js";
import { meetingRoutes as portalMeetingRoutes } from "../meetings/meeting.routes.js";
import * as meetingCtrl from "../meetings/meeting.controller.js";
import { messageParam } from "../communication/communication.validation.js";
import { companyTaxDetailsSchema } from "../clients/client.validation.js";
import * as compliance from "../compliance/compliance.service.js";
import { fileSchema, type FileInput } from "../compliance/compliance.validation.js";
import { proofUpload } from "../compliance/compliance.routes.js";
import { AppError } from "../../utils/app-error.js";
import { approvalDecisionSchema, clientTaskSchema, meetingRequestSchema, newThreadSchema, portalBranchSchema, portalClientUpdateSchema, portalFinancialProfileSchema, portalServicesSchema, portalStakeholderParams, portalStakeholderSchema, replySchema, settingsSchema, tasksQuerySchema, uploadMetaSchema } from "./client-portal.validation.js";
import { startInvoicePayment } from "../payments/easebuzz/easebuzz.service.js";
import { signupRoutes } from "../signup/signup.routes.js";
import { attachDocumentSchema, createFolderSchema, moveDocumentSchema, renameFolderSchema, shareFolderSchema } from "../document-folders/document-folder.validation.js";
import { journlPortalStatus, publishedForClient } from "../journl/journl.results.js";

/** Resolves the signed-in user's company once per request; every handler reads only that company. */
const withClient: RequestHandler = async (req, res, next) => {
  res.locals.client = await requireContext(req.user!);
  next();
};

/** Client portal API: /api/app (client owners and members only). */
export const clientPortalRoutes = Router();

clientPortalRoutes.use(authenticate, authorize(...CLIENT_ROLES));
clientPortalRoutes.get("/context", c.context);
clientPortalRoutes.use(withClient);
clientPortalRoutes.use("/signup", signupRoutes);
clientPortalRoutes.use(exploreRoutes);

clientPortalRoutes.get("/dashboard", c.dashboard);
clientPortalRoutes.get("/business", c.business);
clientPortalRoutes.get("/team", c.team);
clientPortalRoutes.get("/team/:id", validate({ params: idParam }), c.teamMember);
// Accountanz admins a file can be shared with for support (they see private files only when shared).
clientPortalRoutes.get("/support-staff", c.supportStaff);
clientPortalRoutes.get("/documents", c.documents);
clientPortalRoutes.post("/documents", documentUpload(), multipartFields(uploadMetaSchema), c.upload);
clientPortalRoutes.get("/documents/:id/file", validate({ params: idParam }), c.downloadDocument);
clientPortalRoutes.patch("/documents/:id", validate({ params: idParam, body: moveDocumentSchema }), c.moveDocument);
clientPortalRoutes.get("/folders", c.folders);
clientPortalRoutes.post("/folders", validate({ body: createFolderSchema }), c.createFolder);
clientPortalRoutes.patch("/folders/:id", validate({ params: idParam, body: renameFolderSchema }), c.renameFolder);
clientPortalRoutes.delete("/folders/:id", validate({ params: idParam }), c.deleteFolder);
clientPortalRoutes.put("/folders/:id/share", validate({ params: idParam, body: shareFolderSchema }), c.shareFolder);
clientPortalRoutes.put("/documents/:id/share", validate({ params: idParam, body: shareFolderSchema }), c.shareDocument);
clientPortalRoutes.post("/requests/:id/attach", validate({ params: idParam, body: attachDocumentSchema }), c.attachToRequest);
clientPortalRoutes.get("/requests", c.requests);
clientPortalRoutes.get("/requests/:id/messages", validate({ params: idParam }), c.requestConversation);
clientPortalRoutes.post("/requests/:id/messages", validate({ params: idParam, body: requestMessageSchema }), c.replyToRequest);
clientPortalRoutes.get("/tasks", validate({ query: tasksQuerySchema }), c.tasks);
clientPortalRoutes.get("/tasks/:id", validate({ params: idParam }), c.task);
clientPortalRoutes.post("/tasks", validate({ body: clientTaskSchema }), c.createTask);
clientPortalRoutes.patch("/tasks/:id", validate({ params: idParam, body: clientTaskSchema }), c.updateTask);
clientPortalRoutes.delete("/tasks/:id", validate({ params: idParam }), c.deleteTask);
clientPortalRoutes.get("/reports", c.reports);
// JournL: the connection status and the financial results the team has published (never live or draft figures).
clientPortalRoutes.get("/journl", async (_req, res) => void res.json(await journlPortalStatus((res.locals.client as ClientContext).clientId)));
clientPortalRoutes.get("/financials", async (_req, res) => void res.json({ items: await publishedForClient((res.locals.client as ClientContext).clientId) }));
clientPortalRoutes.get("/reports/:id/file", validate({ params: idParam }), c.downloadReport);
clientPortalRoutes.get("/approvals", c.approvals);
clientPortalRoutes.post("/approvals/:id/decision", validate({ params: idParam, body: approvalDecisionSchema }), c.decideApproval);
clientPortalRoutes.get("/messages", c.threads);
clientPortalRoutes.post("/messages", validate({ body: newThreadSchema }), c.startThread);
clientPortalRoutes.get("/messages/mentionable", c.mentionable);
clientPortalRoutes.get("/messages/task-refs", c.taskRefs);
clientPortalRoutes.get("/messages/:id", validate({ params: idParam }), c.thread);
clientPortalRoutes.post("/messages/:id", validate({ params: idParam, body: replySchema }), c.reply);
clientPortalRoutes.patch("/messages/:id/:messageId", validate({ params: messageParam, body: replySchema }), c.editMessage);
clientPortalRoutes.get("/meetings", c.meetings);
clientPortalRoutes.get("/meeting-requests", c.meetingRequests);
clientPortalRoutes.post("/meeting-requests", validate({ body: meetingRequestSchema }), c.requestMeeting);
clientPortalRoutes.post("/meeting-requests/:id/withdraw", validate({ params: idParam }), c.withdrawMeetingRequest);
clientPortalRoutes.post("/meetings/:id/join", validate({ params: idParam }), meetingCtrl.join);
clientPortalRoutes.post("/meetings/:id/recording/sync", validate({ params: idParam }), meetingCtrl.syncRecording);
clientPortalRoutes.use("/meetings/video", portalMeetingRoutes);
clientPortalRoutes.get("/billing", c.billing);
clientPortalRoutes.get("/compliance", async (_req, res) => void res.json(await compliance.clientView((res.locals.client as ClientContext).clientId)));
clientPortalRoutes.post("/compliance/:id/file", validate({ params: idParam, body: fileSchema }), async (req, res) => {
  const ctx = res.locals.client as ClientContext;
  if (ctx.role !== "owner") throw AppError.forbidden("Only the company owner can record filings");
  res.json(await compliance.clientFile(req.user!, ctx.clientId, (res.locals.params as IdParam).id, req.body as FileInput));
});
clientPortalRoutes.post("/compliance/:id/proof", validate({ params: idParam }), proofUpload(), async (req, res) => {
  const ctx = res.locals.client as ClientContext;
  if (ctx.role !== "owner") throw AppError.forbidden("Only the company owner can record filings");
  if (!req.file) throw new AppError("VALIDATION_ERROR", "Choose a file");
  res.json(await compliance.clientAddProof(req.user!, ctx.clientId, (res.locals.params as IdParam).id, req.file));
});
// "Pay now": returns the Easebuzz checkout URL for the invoice's remaining balance.
clientPortalRoutes.post("/invoices/:id/pay", validate({ params: idParam }), async (req, res) => {
  const { id } = res.locals.params as IdParam;
  res.json(await startInvoicePayment(req.user!, (res.locals.client as ClientContext).clientId, id));
});
clientPortalRoutes.get("/packages", c.packages);
clientPortalRoutes.get("/proposal", c.proposal);
clientPortalRoutes.post("/proposal/accept", c.acceptProposal);
clientPortalRoutes.post("/packages/:id/choose", validate({ params: idParam }), c.choosePackage);
// Once the agreement has gone out, a different package is asked for (staff approve it) rather than chosen.
clientPortalRoutes.post("/package-changes", validate({ body: packageChangeRequestSchema }), async (req, res) =>
  void res.status(201).json(await packageChanges.requestChange(req.user!, res.locals.client as ClientContext, req.body)),
);
clientPortalRoutes.post("/package-changes/:id/withdraw", validate({ params: idParam }), async (req, res) =>
  void res.json(await packageChanges.withdrawChange(req.user!, res.locals.client as ClientContext, (res.locals.params as IdParam).id)),
);
clientPortalRoutes.get("/settings", c.settings);
clientPortalRoutes.patch("/settings", validate({ body: settingsSchema }), c.updateSettings);
clientPortalRoutes.patch("/client", validate({ body: portalClientUpdateSchema }), c.updateClient);
clientPortalRoutes.put("/business/tax-details", validate({ body: companyTaxDetailsSchema }), c.saveTaxDetails);
clientPortalRoutes.post("/business/stakeholders", validate({ body: portalStakeholderSchema }), c.addStakeholder);
clientPortalRoutes.patch("/business/stakeholders/:id", validate({ params: portalStakeholderParams, body: portalStakeholderSchema }), c.updateStakeholder);
clientPortalRoutes.delete("/business/stakeholders/:id", validate({ params: portalStakeholderParams }), c.removeStakeholder);
clientPortalRoutes.post("/business/branches", validate({ body: portalBranchSchema }), c.addBranch);
clientPortalRoutes.patch("/business/branches/:id", validate({ params: portalStakeholderParams, body: portalBranchSchema }), c.updateBranch);
clientPortalRoutes.delete("/business/branches/:id", validate({ params: portalStakeholderParams }), c.removeBranch);
clientPortalRoutes.put("/business/financial-profile", validate({ body: portalFinancialProfileSchema }), c.saveFinancialProfile);
clientPortalRoutes.put("/business/services", validate({ body: portalServicesSchema }), c.saveServices);
