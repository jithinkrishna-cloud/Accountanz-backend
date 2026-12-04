import { withTransaction } from "../../database/connection.js";
import { requestLabel } from "../../utils/cr.js";
import { notifyRequestAssigned, notifyRequestStaffReply } from "../notifications/notification.service.js";
import type { AuthUser } from "../../types/auth.types.js";
import { AppError } from "../../utils/app-error.js";
import { deleteFile, openFile, saveFile } from "../../utils/file-storage.js";
import { activeTeamRoles, clientScope, isAdmin, requireClientAccess, TASK_MANAGER_ROLES } from "../access/client-access.js";
import { recordAudit } from "../audit/audit.service.js";
import { emitWorkflowEvent } from "../workflows/workflow.events.js";
import { notifyDocumentRequested } from "../notifications/notification.service.js";
import { listFoldersForClients, VISIBLE_FOLDERS_SQL } from "../document-folders/document-folder.repository.js";
import { assertStaffFolder, canSeeDocument, createRequestFolder, documentVisibility, folderPaths, moveDocument } from "../document-folders/document-folder.service.js";
import type { MoveDocumentInput } from "../document-folders/document-folder.validation.js";
import { queueOnUpload } from "../ocr/ocr.service.js";
import { onRequestCancelled } from "../compliance/compliance.documents.js";
import * as repo from "./document.repository.js";
import type { DocumentRow, DocumentStatus } from "./document.types.js";
import type { CreateRequestInput, DocumentListQuery, RequestListQuery, RequestPriorityInput, StaffUploadInput } from "./document.validation.js";

/**
 * One document workflow for admins (every client) and accountants (clients they are assigned to today).
 * The storage key never leaves the server.
 */
const toView = ({ file_path: _key, ...doc }: DocumentRow) => doc;

async function requireDocument(actor: AuthUser, id: number) {
  const doc = await repo.findDocument(id);
  if (!doc) throw AppError.notFound("Document");
  await requireClientAccess(actor, doc.client_id, "Document");
  // A file in a client folder that isn't shared with this accountant: same answer as a missing one.
  if (!(await canSeeDocument(actor, doc))) throw AppError.notFound("Document");
  return doc;
}

async function assertTaskOnClient(taskId: number | null | undefined, clientId: number) {
  if (taskId && !(await repo.taskBelongsToClient(taskId, clientId))) {
    throw new AppError("VALIDATION_ERROR", "That task belongs to another client", { fieldErrors: { task_id: ["Choose one of this client's tasks"] } });
  }
}

export async function listDocuments(actor: AuthUser, q: DocumentListQuery) {
  const scope = clientScope(actor, "d.client_id");
  const visible = documentVisibility(actor, "d");
  const where = { sql: `${scope.sql} AND ${visible.sql}`, params: [...scope.params, ...visible.params] };
  // A file shared on its own can sit in a client folder this accountant can't open: show it at the top level
  // instead, or they could only find it by searching.
  if (q.folder_id === "root") {
    where.sql += ` AND (d.folder_id IS NULL OR d.folder_id NOT IN (${VISIBLE_FOLDERS_SQL}))`;
    where.params.push(actor.id);
    q = { ...q, folder_id: undefined };
  }
  const page = await repo.listDocuments(q, where);
  // The client's own folder ("Bank / 2026 / March") so staff can see where a file was filed.
  const clientIds = [...new Set(page.items.filter((d) => d.folder_id).map((d) => d.client_id))];
  const paths = folderPaths(await listFoldersForClients(clientIds));
  return { ...page, items: page.items.map((d) => ({ ...toView(d), folder_path: d.folder_id ? (paths.get(d.folder_id) ?? null) : null })) };
}

export async function changeStatus(actor: AuthUser, id: number, status: DocumentStatus) {
  const doc = await requireDocument(actor, id);
  if (doc.status !== status) {
    await withTransaction(async (conn) => {
      await repo.setDocumentStatus(id, status, actor.id, conn);
      await recordAudit(actor, { action: `Document ${status}`, entityType: "Document", entityId: id, clientId: doc.client_id, details: doc.file_name }, conn);
    });
  }
  return toView((await repo.findDocument(id))!);
}

export async function openDocument(actor: AuthUser, id: number) {
  const doc = await requireDocument(actor, id);
  return { file: await openFile(doc.file_path), name: doc.file_name };
}

/** Staff add a document on the client's behalf (received by e-mail, WhatsApp, in person). */
export async function uploadDocument(actor: AuthUser, input: StaffUploadInput, file: Express.Multer.File) {
  await requireClientAccess(actor, input.client_id);
  await assertTaskOnClient(input.task_id, input.client_id);
  await assertStaffFolder(actor, input.client_id, input.folder_id);
  const key = await saveFile("documents", file.originalname, file.buffer, file.mimetype);
  try {
    const id = await withTransaction(async (conn) => {
      const docId = await repo.insertDocument(input, { key, name: file.originalname, mime: file.mimetype, size: file.size }, actor.id, conn);
      await recordAudit(actor, { action: "Document uploaded", entityType: "Document", entityId: docId, clientId: input.client_id, details: file.originalname }, conn);
      return docId;
    });
    const saved = (await repo.findDocument(id))!;
    await queueOnUpload(saved);
    return toView(saved);
  } catch (err) {
    await deleteFile(key);
    throw err;
  }
}

/** Staff file a document they can see into a folder they can see (null = top level). */
export async function moveToFolder(actor: AuthUser, id: number, input: MoveDocumentInput) {
  const doc = await requireDocument(actor, id);
  await assertStaffFolder(actor, doc.client_id, input.folder_id);
  await moveDocument(actor, doc.client_id, id, input);
  return toView((await repo.findDocument(id))!);
}

// ── Requests ──
export const listRequests = (actor: AuthUser, q: RequestListQuery) => repo.listRequests(q, clientScope(actor, "r.client_id"));

export async function createRequest(actor: AuthUser, input: CreateRequestInput) {
  await requireClientAccess(actor, input.client_id);
  const task = await repo.findTaskForRequest(input.task_id, input.client_id);
  if (!task) throw new AppError("VALIDATION_ERROR", "That task belongs to another client", { fieldErrors: { task_id: ["Choose one of this client's tasks"] } });
  // The request's period defaults to its task's period.
  if (!input.period) input = { ...input, period: task.period };
  const id = await withTransaction(async (conn) => {
    // Files sent for the request land in "<Mon YYYY> / <task> / <description>" (shared with the client and the team).
    const folderId = await createRequestFolder({ clientId: input.client_id, period: input.period, taskTitle: task.title, description: input.description, userId: actor.id }, conn);
    const requestId = await repo.insertRequest(input, actor.id, folderId, conn);
    await emitWorkflowEvent(conn, { module: "request", type: "created", recordId: requestId, clientId: input.client_id, actorId: actor.id });
    await recordAudit(actor, { action: "Document requested", entityType: "DocumentRequest", entityId: requestId, clientId: input.client_id, details: requestLabel(requestId, input.description) }, conn);
    return requestId;
  });
  void notifyDocumentRequested(id, { clientId: input.client_id, requester: actor.fullName, description: input.description, period: input.period, dueDate: input.due_date });
  return (await repo.findRequest(id))!;
}

/** Staff re-prioritise an open request; fulfilled and cancelled ones keep theirs. */
export async function setRequestPriority(actor: AuthUser, id: number, input: RequestPriorityInput) {
  const existing = await repo.findRequest(id);
  if (!existing) throw AppError.notFound("Request");
  await requireClientAccess(actor, existing.client_id, "Request");
  if (existing.priority === input.priority) return existing;
  await withTransaction(async (conn) => {
    const row = await repo.findRequest(id, conn);
    if (row?.status !== "open") throw AppError.conflict("Only open requests can be re-prioritised");
    await repo.setRequestPriority(id, input.priority, conn);
    await recordAudit(actor, { action: "Request priority changed", entityType: "DocumentRequest", entityId: id, clientId: existing.client_id, details: `${existing.reference} · ${existing.description}: ${existing.priority} → ${input.priority}` }, conn);
  });
  return (await repo.findRequest(id))!;
}

/** Only open requests can be withdrawn; fulfilled ones keep their history. */
export async function cancelRequest(actor: AuthUser, id: number) {
  const existing = await repo.findRequest(id);
  if (!existing) throw AppError.notFound("Request");
  await requireClientAccess(actor, existing.client_id, "Request");
  await withTransaction(async (conn) => {
    const row = await repo.findRequest(id, conn);
    if (row?.status !== "open") throw AppError.conflict("Only open requests can be cancelled");
    await repo.cancelRequest(id, conn);
    await emitWorkflowEvent(conn, { module: "request", type: "cancelled", recordId: id, clientId: existing.client_id, actorId: actor.id });
    await recordAudit(actor, { action: "Document request cancelled", entityType: "DocumentRequest", entityId: id, clientId: existing.client_id, details: `${existing.reference} · ${existing.description}` }, conn);
  });
  await onRequestCancelled(id, actor);
  return (await repo.findRequest(id))!;
}

// ── Request conversations and assignment ──

/** Admins, and finance managers or CFOs on the client today, assign requests (the same people who edit tasks). */
export async function canAssignRequests(actor: AuthUser, clientId: number) {
  if (!TASK_MANAGER_ROLES.includes(actor.role)) return false;
  return isAdmin(actor) || (await activeTeamRoles(actor.id, clientId)).length > 0;
}

const roleLabel = (a: { portal_role: string; team_roles: string | null }) => {
  if (a.team_roles) return a.team_roles.split(",").map((r) => humanizeRole(r)).join(", ");
  return a.portal_role === "super_admin" || a.portal_role === "ops_admin" ? "Admin" : humanizeRole(a.portal_role);
};
const humanizeRole = (r: string) => (r === "cfo" ? "CFO" : r.replaceAll("_", " ").replace(/^\w/, (c) => c.toUpperCase()));

/** A request as staff open it: details, the conversation, and (for those who may assign) who it can go to. */
export async function getRequestDetail(actor: AuthUser, id: number) {
  const request = await repo.findRequest(id);
  if (!request) throw AppError.notFound("Request");
  await requireClientAccess(actor, request.client_id, "Request");
  const canAssign = request.status === "open" && (await canAssignRequests(actor, request.client_id));
  const [messages, assignees] = await Promise.all([repo.requestMessages(id), canAssign ? repo.eligibleAssignees(request.client_id) : Promise.resolve([])]);
  return {
    ...request,
    can_assign: canAssign,
    can_reply: request.status === "open",
    assignees: assignees.map((a) => ({ id: a.id, full_name: a.full_name, role: roleLabel(a) })),
    messages,
  };
}

/**
 * Adds a message to a request's conversation (creating the thread on the first message). Shared by both portals,
 * which check access first. Closed requests keep their history but take no more messages.
 */
export async function addRequestMessage(actor: AuthUser, requestId: number, body: string) {
  return withTransaction(async (conn) => {
    const request = await repo.findRequest(requestId, conn);
    if (!request) throw AppError.notFound("Request");
    if (request.status !== "open") {
      throw AppError.conflict(`${request.reference} is ${request.status}, so its conversation is closed. Use Messages for anything further.`);
    }
    const label = requestLabel(request.id, request.description);
    const threadId = (await repo.requestThreadId(requestId, conn)) ?? (await repo.insertRequestThread(requestId, request.client_id, label, actor.id, conn));
    const messageId = await repo.insertRequestMessage(threadId, actor.id, body, conn);
    if (actor.role === "client_owner" || actor.role === "client_member") {
      await emitWorkflowEvent(conn, { module: "request", type: "client_replied", recordId: requestId, clientId: request.client_id, actorId: actor.id, data: { message_id: messageId } });
    }
    await recordAudit(actor, { action: "Request message sent", entityType: "DocumentRequest", entityId: requestId, clientId: request.client_id, details: label }, conn);
    return { request, label, messageId };
  });
}

/** Staff reply on a request: the client's users are told. */
export async function replyToRequest(actor: AuthUser, id: number, body: string) {
  const existing = await repo.findRequest(id);
  if (!existing) throw AppError.notFound("Request");
  await requireClientAccess(actor, existing.client_id, "Request");
  const { label, messageId } = await addRequestMessage(actor, id, body);
  void notifyRequestStaffReply({ requestId: id, label, clientId: existing.client_id, author: actor.fullName, authorId: actor.id, body, messageId });
  return getRequestDetail(actor, id);
}

/** Assign or reassign an open request to someone on the client's team (or an admin). */
export async function setRequestAssignee(actor: AuthUser, id: number, assigneeId: number) {
  const existing = await repo.findRequest(id);
  if (!existing) throw AppError.notFound("Request");
  await requireClientAccess(actor, existing.client_id, "Request");
  if (!(await canAssignRequests(actor, existing.client_id))) throw AppError.forbidden("Only admins, and finance managers or CFOs on this client, can assign requests");
  const person = (await repo.eligibleAssignees(existing.client_id)).find((a) => a.id === assigneeId);
  if (!person) throw new AppError("VALIDATION_ERROR", "Pick someone on this client's team, or an admin", { fieldErrors: { assignee_id: ["Pick someone on this client's team, or an admin"] } });
  if (existing.assignee_id === assigneeId) return getRequestDetail(actor, id);
  await withTransaction(async (conn) => {
    const row = await repo.findRequest(id, conn);
    if (row?.status !== "open") throw AppError.conflict("Only open requests can be reassigned");
    await repo.setRequestAssignee(id, assigneeId, conn);
    await emitWorkflowEvent(conn, { module: "request", type: "assigned", recordId: id, clientId: existing.client_id, actorId: actor.id, data: { assignee_id: assigneeId } });
    await recordAudit(
      actor,
      { action: "Request assigned", entityType: "DocumentRequest", entityId: id, clientId: existing.client_id, details: `${existing.reference} · ${existing.description}: ${existing.assignee_name ?? "Unassigned"} → ${person.full_name}` },
      conn,
    );
  });
  if (assigneeId !== actor.id) {
    void notifyRequestAssigned({ requestId: id, label: requestLabel(id, existing.description), clientId: existing.client_id, assigneeId, by: actor.fullName, at: Date.now() });
  }
  return getRequestDetail(actor, id);
}
