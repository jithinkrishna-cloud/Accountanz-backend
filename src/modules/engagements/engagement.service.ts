import { withTransaction } from "../../database/connection.js";
import type { AuthUser } from "../../types/auth.types.js";
import { AppError } from "../../utils/app-error.js";
import { deleteFile, openFile, saveFile } from "../../utils/file-storage.js";
import { humanize } from "../../utils/format.js";
import { recordAudit } from "../audit/audit.service.js";
import * as clientRepo from "../clients/client.repository.js";
import { countLiveInvoices, issueInvoice } from "../invoices/invoice.repository.js";
import { notifyInvoiceIssued } from "../notifications/notification.service.js";
import { findPackageById } from "../packages/package.repository.js";
import { syncCaseWithEngagement } from "../onboarding/onboarding.sync.js";
import * as onboardingRepo from "../onboarding/onboarding.repository.js";
import { onEngagementActivated, onEngagementEnded } from "../projects/client-space-hooks.js";
import { refreshClientCompliance } from "../compliance/compliance.refresh.js";
import * as repo from "./engagement.repository.js";
import { ENGAGEMENT_TRANSITIONS } from "./engagement.types.js";
import type { EngagementInput, EngagementListQuery, EngagementUpdateInput, StatusInput } from "./engagement.validation.js";

const fieldError = (field: string, message: string) => new AppError("VALIDATION_ERROR", message, { fieldErrors: { [field]: [message] } });

export async function listEngagements(q: EngagementListQuery) {
  const [page, counts] = await Promise.all([repo.listEngagements(q), repo.statusCounts()]);
  return { ...page, counts };
}

export async function getEngagement(id: number) {
  const row = await repo.findEngagement(id);
  if (!row) throw AppError.notFound("Engagement");
  return row;
}

async function assertActivePackage(packageId: number) {
  const pkg = await findPackageById(packageId);
  if (!pkg || !pkg.is_active) throw fieldError("package_id", "Choose an active package");
  return pkg;
}

export async function createEngagement(actor: AuthUser, input: EngagementInput) {
  const client = await clientRepo.findClientById(input.client_id);
  if (!client) throw fieldError("client_id", "Choose a client");
  if (client.status === "exited") throw fieldError("client_id", "This client has exited; reactivate it first");
  const pkg = await assertActivePackage(input.package_id);

  const id = await withTransaction(async (conn) => {
    const open = await repo.findOpenEngagement(input.client_id, conn);
    if (open) throw AppError.conflict(`This client already has an open engagement (#${open.id}, ${open.status}). End it before starting another.`);
    // An open proposal is the offer on the table: an engagement on another package would contradict it.
    const oc = await onboardingRepo.lockLatestCaseForClient(input.client_id, conn);
    if (oc?.stage === "proposal_sent" && oc.suggested_package_id !== input.package_id) {
      throw AppError.conflict("A proposal for a different package is waiting for this client. Take it back to assessment from Onboarding first, or wait for them to accept it.");
    }
    const startDate = input.start_date ?? (input.activate_now ? new Date().toISOString().slice(0, 10) : input.start_date);
    const newId = await repo.insertEngagement({ ...input, start_date: startDate }, conn);
    await recordAudit(actor, { action: "Engagement created", entityType: "Engagement", entityId: newId, clientId: input.client_id, details: `${client.legal_name} on ${pkg.name}` }, conn);
    if (input.service_ids) {
      const wanted = [...new Set(input.service_ids)].sort((a, b) => a - b);
      const fromPackage = await repo.packageServiceIds(input.package_id, conn);
      // Only store a list when it differs from the package; otherwise the package's services apply.
      if (wanted.join(",") !== fromPackage.join(",")) {
        if (!(await repo.servicesExist(wanted, conn))) throw fieldError("service_ids", "Pick services from the catalogue");
        await repo.setEngagementServices(newId, wanted, conn);
        await recordAudit(actor, { action: "Engagement services customised", entityType: "Engagement", entityId: newId, clientId: input.client_id, details: `${wanted.length} service(s), differs from ${pkg.name}` }, conn);
      }
    }
    if (input.activate_now) {
      // Direct onboarding by an admin: active immediately. The signed agreement can be uploaded later; no first
      // invoice is issued here (billing starts with the regular billing run).
      if (client.status === "lead" || client.status === "onboarding") await clientRepo.updateClient(input.client_id, { status: "active" }, conn);
      await repo.setStatus(newId, "active", conn);
      await recordAudit(actor, { action: "Engagement status changed", entityType: "Engagement", entityId: newId, clientId: input.client_id, details: "Draft → Active (activated on creation, no agreement or first invoice)" }, conn);
    }
    await syncCaseWithEngagement(actor, input.client_id, "team", conn);
    if (input.activate_now) await onEngagementActivated(actor, input.client_id, conn);
    return newId;
  });
  await refreshClientCompliance(input.client_id); // its services decide who files what
  return getEngagement(id);
}

/** Dates can change until the engagement ends; the package only while it is still a draft. */
export async function updateEngagement(actor: AuthUser, id: number, input: EngagementUpdateInput) {
  if (input.package_id) await assertActivePackage(input.package_id);
  const clientId = await withTransaction(async (conn) => {
    const e = await repo.lockEngagement(id, conn);
    if (!e) throw AppError.notFound("Engagement");
    if (e.status === "ended") throw AppError.conflict("An ended engagement can't be changed");
    if (input.package_id && input.package_id !== e.package_id && e.status !== "draft") {
      throw fieldError("package_id", "Once sent, the package changes through “Change package”");
    }
    await repo.updateEngagement(id, input, conn);
    await recordAudit(actor, { action: "Engagement updated", entityType: "Engagement", entityId: id, clientId: e.client_id, details: Object.keys(input).map(humanize).join(", ").toLowerCase() }, conn);
    if (input.package_id && input.package_id !== e.package_id) await syncCaseWithEngagement(actor, e.client_id, "team", conn);
    return e.client_id;
  });
  await refreshClientCompliance(clientId);
  return getEngagement(id);
}

/**
 * Moves an engagement through draft → sent → accepted → active → ended.
 * Activation needs the signed agreement, makes the client active and issues the first invoice
 * (package fee + GST) in the same transaction.
 */
export async function changeStatus(actor: AuthUser, id: number, input: StatusInput) {
  let clientId: number | null = null;
  const issued = await withTransaction(async (conn) => {
    const e = await repo.lockEngagement(id, conn);
    if (!e) throw AppError.notFound("Engagement");
    clientId = e.client_id;
    if (!ENGAGEMENT_TRANSITIONS[e.status].includes(input.to)) {
      throw AppError.conflict(`An engagement can't move from ${humanize(e.status)} to ${humanize(input.to)}`);
    }

    let invoice: Awaited<ReturnType<typeof issueInvoice>> | null = null;
    if (input.to === "active") {
      if (!e.agreement_file_path) throw AppError.conflict("Upload the signed agreement before activating");
      const otherOpen = await repo.findOpenEngagement(e.client_id, conn, e.id);
      if (otherOpen?.status === "active") throw AppError.conflict(`This client already has an active engagement (#${otherOpen.id})`);
      const client = await clientRepo.findClientById(e.client_id, conn);
      if (client && (client.status === "lead" || client.status === "onboarding")) {
        await clientRepo.updateClient(e.client_id, { status: "active" }, conn);
      }
      if ((await countLiveInvoices(e.id, conn)) === 0) invoice = await issueInvoice(e.id, conn);
    }

    await repo.setStatus(id, input.to, conn);
    if (input.to === "active") await onEngagementActivated(actor, e.client_id, conn);
    // Only an engagement that was live owns the primary space; ending a draft/sent/accepted one leaves it alone.
    else if (input.to === "ended" && e.status === "active") await onEngagementEnded(actor, e.client_id, conn);
    await recordAudit(actor, { action: "Engagement status changed", entityType: "Engagement", entityId: id, clientId: e.client_id, details: `${humanize(e.status)} → ${humanize(input.to)}` }, conn);
    // Accepted or active on the engagement means accepted in onboarding too.
    if (input.to === "accepted" || input.to === "active") await syncCaseWithEngagement(actor, e.client_id, "team", conn);
    if (invoice) {
      await recordAudit(
        actor,
        { action: "Invoice issued", entityType: "ServiceInvoice", entityId: invoice.id, clientId: e.client_id, details: `${invoice.invoice_number} for ${invoice.period}: ${invoice.total} incl. GST (first invoice on activation)` },
        conn,
      );
    }
    return invoice;
  });
  if (issued) void notifyInvoiceIssued(issued.id);
  await refreshClientCompliance(clientId); // an active engagement's services decide who files what
  return { engagement: await getEngagement(id), invoice: issued };
}

export async function uploadAgreement(actor: AuthUser, id: number, file: Express.Multer.File) {
  const stored = await saveFile("agreements", file.originalname, file.buffer, file.mimetype);
  const fileName = file.originalname.slice(0, 255);
  let replaced: string | null = null;
  try {
    await withTransaction(async (conn) => {
      const e = await repo.lockEngagement(id, conn);
      if (!e) throw AppError.notFound("Engagement");
      if (e.status === "ended") throw AppError.conflict("An ended engagement can't take a new agreement");
      replaced = e.agreement_file_path;
      await repo.setAgreement(id, stored, fileName, actor.id, conn);
      await recordAudit(actor, { action: "Agreement uploaded", entityType: "Engagement", entityId: id, clientId: e.client_id, details: fileName }, conn);
    });
  } catch (err) {
    await deleteFile(stored);
    throw err;
  }
  await deleteFile(replaced);
  return getEngagement(id);
}

export async function agreementDownload(id: number) {
  const row = await repo.findAgreement(id);
  if (!row) throw AppError.notFound("Engagement");
  if (!row.agreement_file_path) throw AppError.notFound("Agreement");
  return { file: await openFile(row.agreement_file_path), name: row.agreement_file_name ?? "agreement" };
}

/**
 * Admin shortcut: a draft, sent or accepted engagement goes active straight away, skipping the remaining steps.
 * Like direct onboarding, it needs no signed agreement and issues no first invoice (billing starts with the
 * regular billing run). The client becomes active and its workspace is provisioned.
 */
export async function activateNow(actor: AuthUser, id: number) {
  const clientId = await withTransaction(async (conn) => {
    const e = await repo.lockEngagement(id, conn);
    if (!e) throw AppError.notFound("Engagement");
    if (e.status === "active") throw AppError.conflict("This engagement is already active");
    if (e.status === "ended") throw AppError.conflict("An ended engagement can't be activated");
    const otherOpen = await repo.findOpenEngagement(e.client_id, conn, e.id);
    if (otherOpen?.status === "active") throw AppError.conflict(`This client already has an active engagement (#${otherOpen.id})`);
    const client = await clientRepo.findClientById(e.client_id, conn);
    if (client && (client.status === "lead" || client.status === "onboarding")) await clientRepo.updateClient(e.client_id, { status: "active" }, conn);
    if (!e.start_date) await repo.updateEngagement(e.id, { start_date: new Date().toISOString().slice(0, 10) }, conn);
    await repo.setStatus(id, "active", conn);
    await recordAudit(actor, { action: "Engagement status changed", entityType: "Engagement", entityId: id, clientId: e.client_id, details: `${humanize(e.status)} → Active (activated now, no agreement or first invoice)` }, conn);
    await syncCaseWithEngagement(actor, e.client_id, "team", conn);
    await onEngagementActivated(actor, e.client_id, conn);
    return e.client_id;
  });
  await refreshClientCompliance(clientId);
  return getEngagement(id);
}
