import { execute, queryOne, withTransaction } from "../../database/connection.js";
import { requestLabel } from "../../utils/cr.js";
import { documentsReceivedForFilingEmail } from "../../emails/compliance-templates.js";
import type { AuthUser } from "../../types/auth.types.js";
import { AppError } from "../../utils/app-error.js";
import { deleteFile, saveFile } from "../../utils/file-storage.js";
import { logger } from "../../utils/logger.js";
import { sendMail } from "../../utils/mailer.js";
import { recordAudit } from "../audit/audit.service.js";
import { emitWorkflowEvent } from "../workflows/workflow.events.js";
import { requestFolderName } from "../document-folders/document-folder.service.js";
import * as folderRepo from "../document-folders/document-folder.repository.js";
import * as docRepo from "../documents/document.repository.js";
import { notifyDocumentRequested } from "../notifications/notification.service.js";
import { findActiveContact } from "../notifications/notification.repository.js";
import { RULE_BY_CODE } from "./compliance.rules.js";
import type { FilingRow } from "./compliance.repository.js";
import { notifyInApp } from "../notifications/inbox.service.js";
import { mirrorFiling, mirrorFilingNow } from "../project-items/item.sources.js";
import { todayIst } from "../timesheets/timesheet.guard.js";

/**
 * Where compliance meets the Document Centre:
 *  - "waiting on the client" sends a real document request (no task needed), and fulfilling it moves the filing on;
 *  - proof of filing (ack PDF, challan) is stored as a client document in a "Compliance / <filing>" folder that the
 *    client and team both see.
 */

const ruleName = (code: string) => RULE_BY_CODE.get(code)?.name ?? code;
/** "2026-11" style labels are real periods; quarterly/annual labels aren't. */
const periodOf = (label: string) => (/^\d{4}-\d{2}$/.test(label) ? label : null);
const today = () => todayIst();

/** Default for the request's due date: 5 days before the filing; never in the past; never after the filing itself. */
export function defaultRequestDue(filingDue: string, now = today()) {
  const d = new Date(`${filingDue}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 5);
  const fiveBefore = d.toISOString().slice(0, 10);
  if (fiveBefore > now) return fiveBefore;
  // Too close: due today → ask for today; otherwise (coming up, or already late) → tomorrow.
  if (filingDue === now) return now;
  const t = new Date(`${now}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + 1);
  return t.toISOString().slice(0, 10);
}

/** Creates a document request for the filing (in Compliance / <filing>), links it and marks the filing waiting. */
export async function requestFromClient(actor: AuthUser, f: FilingRow, input: { description: string; due_date: string | null }) {
  if (f.status === "filed" || f.status === "not_applicable") throw AppError.conflict("This filing is already closed");
  if (f.request_id && f.request_status === "open") throw AppError.conflict("A document request is already open for this filing");
  const dueDate = input.due_date ?? defaultRequestDue(f.due_date);
  const requestId = await withTransaction(async (conn) => {
    // Everything for a filing sits together: Compliance / <filing> / <request> (the proof goes in Compliance / <filing>).
    const parentId = await proofFolder(f.client_id, ruleName(f.rule_code), actor.id, conn);
    const name = requestFolderName(`${f.period_label} – ${input.description}`);
    const folderId = (await folderRepo.siblingNamed(f.client_id, parentId, name, conn))?.id ?? (await folderRepo.insertFolder({ clientId: f.client_id, parentId, name, userId: actor.id, staff: true }, conn));
    // Compliance requests aren't tied to a task; the column allows that.
    const id = await docRepo.insertRequest({ client_id: f.client_id, task_id: null as unknown as number, description: input.description, period: periodOf(f.period_label), due_date: dueDate }, actor.id, folderId, conn);
    await execute(`UPDATE compliance_filings SET request_id = ?, status = 'waiting_client' WHERE id = ?`, [id, f.id], conn);
    await mirrorFiling(f.id, conn);
    await emitWorkflowEvent(conn, { module: "request", type: "created", recordId: id, clientId: f.client_id, actorId: actor.id });
    await recordAudit(actor, { action: "Document requested", entityType: "DocumentRequest", entityId: id, clientId: f.client_id, details: requestLabel(id, input.description) }, conn);
    await recordAudit(actor, { action: "Filing updated", entityType: "ComplianceFiling", entityId: f.id, clientId: f.client_id, details: `${ruleName(f.rule_code)} ${f.period_label}: waiting on client · documents requested by ${dueDate}` }, conn);
    return id;
  });
  void notifyDocumentRequested(requestId, { clientId: f.client_id, requester: actor.fullName, description: input.description, period: periodOf(f.period_label), dueDate });
  return requestId;
}

/** A request was fulfilled: a filing waiting on it goes back to in progress, and its owner is told. Never throws. */
export async function onRequestFulfilled(requestId: number, actor: AuthUser | null) {
  try {
    const f = await queryOne<{ id: number; client_id: number; client_name: string; rule_code: string; period_label: string; due_date: string; assignee_id: number | null; requested_by: number | null }>(
      `SELECT f.id, f.client_id, COALESCE(c.trade_name, c.legal_name) AS client_name, f.rule_code, f.period_label, f.due_date, f.assignee_id, r.requested_by
         FROM compliance_filings f JOIN clients c ON c.id = f.client_id JOIN document_requests r ON r.id = f.request_id
        WHERE f.request_id = ? AND f.status = 'waiting_client'`,
      [requestId],
    );
    if (!f) return;
    await execute(`UPDATE compliance_filings SET status = 'in_progress' WHERE id = ?`, [f.id]);
    await mirrorFilingNow(f.id);
    await recordAudit(actor, { action: "Filing updated", entityType: "ComplianceFiling", entityId: f.id, clientId: f.client_id, details: `${ruleName(f.rule_code)} ${f.period_label}: documents received → in progress` });
    // The person who asked already hears about the upload (existing notification); tell the owner if that's someone else.
    if (f.assignee_id && f.assignee_id !== f.requested_by) {
      const owner = await findActiveContact(f.assignee_id);
      if (owner) {
        await notifyInApp([owner.id], {
          event: `compliance-docs/${f.id}/${requestId}`,
          category: "compliance",
          title: `Documents received for ${ruleName(f.rule_code)} ${f.period_label}`,
          body: `${f.client_name} · the filing is back in progress`,
          clientId: f.client_id,
          link: (p) => (p === "app" ? null : `/${p}/compliance`),
        });
        const content = documentsReceivedForFilingEmail({ recipientName: owner.full_name, filing: { clientName: f.client_name, ruleName: ruleName(f.rule_code), periodLabel: f.period_label, dueDate: f.due_date } });
        await sendMail({ to: owner.email, ...content, idempotencyKey: `compliance-docs/${f.id}/${requestId}` });
      }
    }
  } catch (err) {
    logger.error({ err, requestId }, "Couldn't move a filing on after its documents arrived");
  }
}

/** A request was cancelled: the filing stays waiting, with a note, so its owner decides what's next. Never throws. */
export async function onRequestCancelled(requestId: number, actor: AuthUser) {
  try {
    const f = await queryOne<{ id: number; client_id: number; rule_code: string; period_label: string; notes: string | null }>(
      `SELECT id, client_id, rule_code, period_label, notes FROM compliance_filings WHERE request_id = ? AND status = 'waiting_client'`,
      [requestId],
    );
    if (!f) return;
    const note = `Document request cancelled ${today()}.`;
    await execute(`UPDATE compliance_filings SET notes = ? WHERE id = ?`, [(f.notes ? `${f.notes}\n${note}` : note).slice(0, 1000), f.id]);
    await recordAudit(actor, { action: "Filing updated", entityType: "ComplianceFiling", entityId: f.id, clientId: f.client_id, details: `${ruleName(f.rule_code)} ${f.period_label}: document request cancelled` });
  } catch (err) {
    logger.error({ err, requestId }, "Couldn't note a cancelled request on its filing");
  }
}

const PROOF_TYPES = /^(application\/pdf|image\/(png|jpe?g|webp))$/i;

/** "Compliance / <filing name>" staff folder (shared with the client), created on first use. */
async function proofFolder(clientId: number, filingName: string, userId: number, conn: Parameters<typeof folderRepo.insertFolder>[1]) {
  const reuse = async (parentId: number | null, name: string) =>
    (await folderRepo.siblingNamed(clientId, parentId, name, conn))?.id ?? (await folderRepo.insertFolder({ clientId, parentId, name, userId, staff: true }, conn));
  return reuse(await reuse(null, "Compliance"), filingName.replace(/[\/]+/g, "-").slice(0, 100));
}

/**
 * Stores a proof file for the filing and links it (replacing an earlier proof keeps the old file in the Document
 * Centre). Clears "proof pending". Works before or after the filing is marked filed.
 */
export async function storeProof(actor: AuthUser, f: FilingRow, file: Express.Multer.File) {
  if (!PROOF_TYPES.test(file.mimetype)) throw new AppError("VALIDATION_ERROR", "Proof must be a PDF or an image (PNG, JPG, WebP)");
  const name = `${ruleName(f.rule_code)} ${f.period_label} – ${file.originalname}`.slice(0, 255);
  const key = await saveFile("documents", file.originalname, file.buffer, file.mimetype);
  try {
    return await withTransaction(async (conn) => {
      const folderId = await proofFolder(f.client_id, ruleName(f.rule_code), actor.id, conn);
      const category = f.rule_code.startsWith("GST") ? "gst" : "other";
      const docId = await docRepo.insertDocument(
        { client_id: f.client_id, task_id: undefined, folder_id: folderId, category, period: periodOf(f.period_label) ?? undefined } as Parameters<typeof docRepo.insertDocument>[0],
        { key, name, mime: file.mimetype, size: file.size },
        actor.id,
        conn,
      );
      await execute(`UPDATE compliance_filings SET proof_document_id = ?, proof_pending_reason = NULL WHERE id = ?`, [docId, f.id], conn);
      await recordAudit(actor, { action: "Filing proof added", entityType: "ComplianceFiling", entityId: f.id, clientId: f.client_id, details: `${ruleName(f.rule_code)} ${f.period_label}: proof added (${file.originalname})${f.proof_pending_reason ? `; was pending: ${f.proof_pending_reason}` : ""}` }, conn);
      return docId;
    });
  } catch (err) {
    await deleteFile(key);
    throw err;
  }
}
