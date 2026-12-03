import { pipeline } from "node:stream/promises";
import type { Request, Response } from "express";
import type { IdParam } from "../../middleware/validate.js";
import type { StoredFile } from "../../utils/file-storage.js";
import * as folderService from "../document-folders/document-folder.service.js";
import type { MoveDocumentInput, RenameFolderInput } from "../document-folders/document-folder.validation.js";
import * as service from "./document.service.js";
import * as ocr from "../ocr/ocr.service.js";
import type { ExtractionUpdateInput } from "../ocr/ocr.validation.js";
import type { CreateRequestInput, DocumentListQuery, DocumentStatusInput, RequestListQuery, RequestPriorityInput, StaffCreateFolderInput, StaffUploadInput } from "./document.validation.js";

const id = (res: Response) => (res.locals.params as IdParam).id;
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

export async function list(req: Request, res: Response) {
  res.json(await service.listDocuments(req.user!, res.locals.query as DocumentListQuery));
}

export async function upload(req: Request, res: Response) {
  res.status(201).json(await service.uploadDocument(req.user!, res.locals.body as StaffUploadInput, req.file!));
}

export async function setStatus(req: Request, res: Response) {
  res.json(await service.changeStatus(req.user!, id(res), (req.body as DocumentStatusInput).status));
}

export async function download(req: Request, res: Response) {
  await sendFile(res, await service.openDocument(req.user!, id(res)), req.query.view === "1");
}

export async function requests(req: Request, res: Response) {
  res.json(await service.listRequests(req.user!, res.locals.query as RequestListQuery));
}

export async function createRequest(req: Request, res: Response) {
  res.status(201).json(await service.createRequest(req.user!, req.body as CreateRequestInput));
}

export async function setRequestPriority(req: Request, res: Response) {
  res.json(await service.setRequestPriority(req.user!, id(res), req.body as RequestPriorityInput));
}

export async function getRequest(req: Request, res: Response) {
  res.json(await service.getRequestDetail(req.user!, id(res)));
}

export async function replyToRequest(req: Request, res: Response) {
  res.status(201).json(await service.replyToRequest(req.user!, id(res), (req.body as { body: string }).body));
}

export async function setRequestAssignee(req: Request, res: Response) {
  res.json(await service.setRequestAssignee(req.user!, id(res), (req.body as { assignee_id: number }).assignee_id));
}

export async function cancelRequest(req: Request, res: Response) {
  res.json(await service.cancelRequest(req.user!, id(res)));
}

export async function moveToFolder(req: Request, res: Response) {
  res.json(await service.moveToFolder(req.user!, id(res), req.body as MoveDocumentInput));
}

// Document Centre folders for one client (shared tree: staff folders plus client folders shared with the user).
export async function folders(req: Request, res: Response) {
  res.json({ items: await folderService.listStaffFolders(req.user!, (res.locals.query as { client_id: number }).client_id) });
}

export async function createFolder(req: Request, res: Response) {
  res.status(201).json(await folderService.createStaffFolder(req.user!, req.body as StaffCreateFolderInput));
}

export async function renameFolder(req: Request, res: Response) {
  res.json(await folderService.renameStaffFolder(req.user!, id(res), req.body as RenameFolderInput));
}

export async function deleteFolder(req: Request, res: Response) {
  await folderService.deleteStaffFolder(req.user!, id(res));
  res.status(204).end();
}

// ── Invoice data (OCR) ──
export const extraction = async (req: Request, res: Response) => void res.json(await ocr.getExtraction(req.user!, id(res)));
export const readInvoice = async (req: Request, res: Response) => void res.json(await ocr.readDocument(req.user!, id(res)));
export const updateExtraction = async (req: Request, res: Response) => void res.json(await ocr.updateExtraction(req.user!, id(res), req.body as ExtractionUpdateInput));
export const verifyExtraction = async (req: Request, res: Response) => void res.json(await ocr.verifyExtraction(req.user!, id(res)));
export const discardExtraction = async (req: Request, res: Response) => void res.json(await ocr.discardExtraction(req.user!, id(res)));
export const extractions = async (req: Request, res: Response) => void res.json(await ocr.listExtractions(req.user!, res.locals.query as { client_id: number; period?: string; status?: string }));

export async function exportExtractions(req: Request, res: Response) {
  const q = res.locals.query as { client_id: number; period?: string };
  const { csv } = await ocr.exportVerified(req.user!, q);
  res.setHeader("Cache-Control", "private, no-store");
  res.attachment(`invoices-${q.client_id}${q.period ? `-${q.period}` : ""}.csv`);
  res.type("text/csv").send(csv);
}
