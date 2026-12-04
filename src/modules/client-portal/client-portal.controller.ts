import { pipeline } from "node:stream/promises";
import type { Request, Response } from "express";
import type { IdParam } from "../../middleware/validate.js";
import type { StoredFile } from "../../utils/file-storage.js";
import { signupPending as isSignupPending } from "../signup/signup.service.js";
import * as service from "./client-portal.service.js";
import * as clientService from "../clients/client.service.js";
import * as taskService from "../tasks/task.service.js";
import * as folderService from "../document-folders/document-folder.service.js";
import * as onboardingService from "../onboarding/onboarding.service.js";
import type { ServiceRequirementsInput } from "../onboarding/onboarding.validation.js";
import type { CompanyTaxDetailsInput, FinancialProfileInput, StakeholderInput } from "../clients/client.validation.js";
import * as repo from "./client-portal.repository.js";
import * as clientRepo from "../clients/client.repository.js";
import * as onboardingRepo from "../onboarding/onboarding.repository.js";
import type { ClientContext } from "./client-portal.types.js";
import type { ClientUpdateInput } from "../clients/client.validation.js";
import type { PortalClientUpdateInput, UploadMeta } from "./client-portal.validation.js";
import { AppError } from "../../utils/app-error.js";

/** Set by the router's context middleware: the signed-in user's company. */
const ctx = (res: Response) => res.locals.client as ClientContext;
const idOf = (res: Response) => (res.locals.params as IdParam).id;

/** Types a browser can show safely in a tab ("View"); everything else (and SVG, which can carry script) downloads. */
const VIEWABLE = /^(application\/pdf|image\/(png|jpe?g|gif|webp))$/i;

async function sendFile(res: Response, { file, name }: { file: StoredFile; name: string }, inline = false) {
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (inline && VIEWABLE.test(file.contentType)) res.setHeader("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(name)}`);
  else res.attachment(name);
  res.type(file.contentType);
  if (Number.isFinite(file.size)) res.setHeader("Content-Length", String(file.size));
  await pipeline(file.stream, res);
}

/** Works without a linked company: tells the frontend which state to show. */
export async function context(req: Request, res: Response) {
  const c = await service.findContext(req.user!);
  // An owner who hasn't finished the signup wizard is sent back to it.
  const signupPending = c?.role === "owner" ? await isSignupPending(c.clientId) : false;
  res.json({ company: c ? { id: c.clientId, name: c.clientName, status: c.clientStatus, role: c.role, can_approve: c.canApprove, signup_pending: signupPending } : null });
}

export const dashboard = async (_req: Request, res: Response) => void res.json(await service.getDashboard(ctx(res)));
export const business = async (_req: Request, res: Response) => void res.json(await service.getBusiness(ctx(res)));
export const team = async (_req: Request, res: Response) => void res.json({ items: await service.getTeam(ctx(res)) });
export const supportStaff = async (_req: Request, res: Response) => void res.json({ items: await folderService.listSupportStaff() });
export const teamMember = async (_req: Request, res: Response) => void res.json(await service.getMemberOverview(ctx(res), idOf(res)));

export const documents = async (_req: Request, res: Response) => void res.json({ items: await service.getDocuments(ctx(res)) });
export const requests = async (_req: Request, res: Response) => void res.json({ items: await service.getRequests(ctx(res)) });
export const requestConversation = async (_req: Request, res: Response) => void res.json(await service.getRequestConversation(ctx(res), (res.locals.params as IdParam).id));
export const replyToRequest = async (req: Request, res: Response) =>
  void res.status(201).json(await service.replyToRequest(req.user!, ctx(res), (res.locals.params as IdParam).id, (req.body as { body: string }).body));
export const reports = async (_req: Request, res: Response) => void res.json({ items: await service.getReports(ctx(res)) });
export const approvals = async (_req: Request, res: Response) => void res.json({ items: await service.getApprovals(ctx(res)) });
export const threads = async (_req: Request, res: Response) => void res.json({ items: await service.getThreads(ctx(res)) });
export const meetings = async (_req: Request, res: Response) => void res.json({ items: await service.getMeetings(ctx(res)) });
export const meetingRequests = async (_req: Request, res: Response) => void res.json({ items: await service.getMeetingRequests(ctx(res)) });
export const requestMeeting = async (req: Request, res: Response) => void res.status(201).json(await service.requestMeeting(req.user!, ctx(res), req.body));

export async function withdrawMeetingRequest(req: Request, res: Response) {
  await service.withdrawMeetingRequest(req.user!, ctx(res), idOf(res));
  res.status(204).end();
}
export const billing = async (_req: Request, res: Response) => void res.json(await service.getBilling(ctx(res)));
export const task = async (_req: Request, res: Response) => void res.json(await service.getTask(ctx(res), idOf(res)));
export const tasks = async (_req: Request, res: Response) => void res.json(await service.getTasks(ctx(res), (res.locals.query as { period?: string }).period));
// Document Centre folders (any depth) and moving files between them.
export const folders = async (_req: Request, res: Response) => void res.json({ items: await folderService.listFolders(ctx(res).clientId) });
export const createFolder = async (req: Request, res: Response) => void res.status(201).json(await folderService.createFolder(req.user!, ctx(res).clientId, req.body));
export const renameFolder = async (req: Request, res: Response) => void res.json(await folderService.renameFolder(req.user!, ctx(res).clientId, idOf(res), req.body));
export async function deleteFolder(req: Request, res: Response) {
  await folderService.deleteFolder(req.user!, ctx(res).clientId, idOf(res));
  res.status(204).end();
}
export const shareDocument = async (req: Request, res: Response) =>
  void res.json(await folderService.shareDocument(req.user!, ctx(res), idOf(res), (req.body as { user_ids: number[] }).user_ids));
export const shareFolder = async (req: Request, res: Response) =>
  void res.json(await folderService.shareFolder(req.user!, ctx(res), idOf(res), (req.body as { user_ids: number[] }).user_ids));
export const attachToRequest = async (req: Request, res: Response) =>
  void res.json(await service.attachExistingDocument(req.user!, ctx(res), idOf(res), (req.body as { document_id: number }).document_id));
export async function moveDocument(req: Request, res: Response) {
  await folderService.moveDocument(req.user!, ctx(res).clientId, idOf(res), req.body);
  res.status(204).end();
}

export const createTask = async (req: Request, res: Response) => void res.status(201).json(await taskService.createTaskForClient(req.user!, ctx(res), req.body));
/** Owner edits / deletes a task the company created, while it's not started. */
export const updateTask = async (req: Request, res: Response) => void res.json(await taskService.updateTaskForClient(req.user!, ctx(res), idOf(res), req.body));
export async function deleteTask(req: Request, res: Response) {
  await taskService.deleteTaskForClient(req.user!, ctx(res), idOf(res));
  res.status(204).end();
}
export const settings = async (_req: Request, res: Response) => void res.json(await service.getSettings(ctx(res)));

export async function upload(req: Request, res: Response) {
  res.status(201).json(await service.uploadDocument(req.user!, ctx(res), res.locals.body as UploadMeta, req.file!));
}
/** `?view=1` opens PDFs and images in the browser tab instead of downloading. */
export const downloadDocument = async (req: Request, res: Response) => sendFile(res, await service.openDocument(ctx(res), idOf(res)), req.query.view === "1");
export const downloadReport = async (_req: Request, res: Response) => sendFile(res, await service.openReport(ctx(res), idOf(res)));

export async function decideApproval(req: Request, res: Response) {
  await service.decideApproval(req.user!, ctx(res), idOf(res), req.body);
  res.status(204).end();
}

export const thread = async (_req: Request, res: Response) => void res.json(await service.getThread(ctx(res), idOf(res)));
export const startThread = async (req: Request, res: Response) => void res.status(201).json(await service.startThread(req.user!, ctx(res), req.body));
export const reply = async (req: Request, res: Response) => void res.status(201).json(await service.reply(req.user!, ctx(res), idOf(res), req.body.body, req.body.mentions, req.body.tasks));
export const editMessage = async (req: Request, res: Response) => {
  const p = res.locals.params as { id: number; messageId: number };
  res.json(await service.editMessage(req.user!, ctx(res), p.id, p.messageId, req.body.body, req.body.mentions, req.body.tasks));
};
export const taskRefs = async (_req: Request, res: Response) => void res.json({ items: await service.getTaskRefs(ctx(res)) });
export const mentionable =async (req: Request, res: Response) => void res.json({ items: await service.getMentionable(req.user!, ctx(res)) });
export const updateSettings = async (req: Request, res: Response) => void res.json(await service.updateSettings(ctx(res), req.body));

export async function updateClient(req: Request, res: Response) {
  const c = ctx(res);
  if (c.role !== "owner") throw AppError.forbidden("Only the company owner can change business details");
  // Body is already validated by portalClientUpdateSchema: only the owner-editable business details survive.
  // updateClient rejects a GSTIN another client uses, mirrors PAN/GSTIN to the tax details and writes the audit entry.
  const input = req.body as PortalClientUpdateInput;
  if (Object.keys(input).length === 0) throw new AppError("VALIDATION_ERROR", "Nothing to update");
  await clientService.updateClient(req.user!, c.clientId, input as ClientUpdateInput);
  res.json(await service.getBusiness(c));
}

/** The rest of My Business is the owner's to keep up to date too. Each save reuses the admin rules and is audited. */
function ownerOf(res: Response) {
  const c = ctx(res);
  if (c.role !== "owner") throw AppError.forbidden("Only the company owner can change business details");
  return c;
}

export async function saveTaxDetails(req: Request, res: Response) {
  const c = ownerOf(res);
  await clientService.saveTaxDetails(req.user!, c.clientId, req.body as CompanyTaxDetailsInput);
  res.json(await service.getBusiness(c));
}

type PortalStakeholder = Pick<StakeholderInput, "stakeholder_type" | "full_name" | "designation" | "ownership_percentage" | "is_primary">;

export async function addStakeholder(req: Request, res: Response) {
  const c = ownerOf(res);
  const input = req.body as PortalStakeholder;
  await clientService.addStakeholder(req.user!, c.clientId, { ...input, email: null, phone: null, pan_number: null, din_number: null, address: null });
  res.json(await service.getBusiness(c));
}

/** Keeps the person's PAN, DIN and contact details, which the portal never sees. */
export async function updateStakeholder(req: Request, res: Response) {
  const c = ownerOf(res);
  const id = idOf(res);
  const existing = await clientRepo.findStakeholder(c.clientId, id);
  if (!existing) throw AppError.notFound("Owner or director");
  const { email, phone, pan_number, din_number, address } = existing;
  await clientService.updateStakeholder(req.user!, c.clientId, id, { ...(req.body as PortalStakeholder), email, phone, pan_number, din_number, address });
  res.json(await service.getBusiness(c));
}

export async function removeStakeholder(req: Request, res: Response) {
  const c = ownerOf(res);
  await clientService.removeStakeholder(req.user!, c.clientId, idOf(res));
  res.json(await service.getBusiness(c));
}

/** Branches (additional places of business). Same rules as the admin side: a GSTIN can't belong to another company. */
export async function addBranch(req: Request, res: Response) {
  const c = ownerOf(res);
  const { name, gstin } = req.body as { name: string; gstin: string | null };
  await clientService.addBranch(req.user!, c.clientId, { name, gstin, external_branch_ref: null });
  res.json(await service.getBusiness(c));
}

export async function updateBranch(req: Request, res: Response) {
  const c = ownerOf(res);
  const id = idOf(res);
  const existing = await clientRepo.findBranch(c.clientId, id);
  if (!existing) throw AppError.notFound("Branch");
  const { name, gstin } = req.body as { name: string; gstin: string | null };
  await clientService.updateBranch(req.user!, c.clientId, id, { name, gstin, external_branch_ref: existing.external_branch_ref ?? null });
  res.json(await service.getBusiness(c));
}

export async function removeBranch(req: Request, res: Response) {
  const c = ownerOf(res);
  await clientService.removeBranch(req.user!, c.clientId, idOf(res));
  res.json(await service.getBusiness(c));
}

export async function saveFinancialProfile(req: Request, res: Response) {
  const c = ownerOf(res);
  const notes = (await clientRepo.getFinancialProfile(c.clientId))?.notes ?? null; // the team's notes stay as they are
  await clientService.saveFinancialProfile(req.user!, c.clientId, { ...(req.body as Omit<FinancialProfileInput, "notes">), notes });
  res.json(await service.getBusiness(c));
}

export async function saveServices(req: Request, res: Response) {
  const c = ownerOf(res);
  const caseId = await repo.latestCaseId(c.clientId);
  if (!caseId) throw AppError.conflict("Your services haven't been set up yet. Message your accounting team to add them.");
  const notes = (await onboardingRepo.getServiceRequirements(caseId))?.notes ?? null;
  await onboardingService.saveServiceRequirements(req.user!, caseId, { ...(req.body as Omit<ServiceRequirementsInput, "notes">), notes });
  res.json(await service.getBusiness(c));
}

export const packages = async (_req: Request, res: Response) => void res.json(await service.getPackages(ctx(res)));
export const proposal = async (_req: Request, res: Response) => void res.json({ proposal: await service.getProposal(ctx(res)) });
export const acceptProposal = async (req: Request, res: Response) => void res.json({ proposal: await service.acceptProposal(req.user!, ctx(res)) });
export const choosePackage = async (req: Request, res: Response) => void res.json(await service.choosePackage(req.user!, ctx(res), idOf(res)));
