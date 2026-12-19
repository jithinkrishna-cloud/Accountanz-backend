import { approvalDecidedEmail, approvalRequestedEmail, clientMessageEmail, companyRegisteredEmail, documentRequestedEmail, documentDueSoonEmail, monthlySummaryEmail, meetingCancelledEmail, meetingRequestDeclinedEmail, meetingRequestedEmail, meetingScheduledEmail, mentionedEmail, proposalAcceptedEmail, proposalSentEmail, reportPublishedEmail, teamMessageEmail, documentReceivedEmail, sharedWithYouEmail, invoiceIssuedEmail, taskAssignedEmail, taskReviewedEmail, taskSubmittedEmail, workspaceSyncIssueEmail } from "../../emails/templates.js";
import { requestLabel } from "../../utils/cr.js";
import { eligibleAssignees } from "../documents/document.repository.js";
import { logger } from "../../utils/logger.js";
import { sendMail } from "../../utils/mailer.js";
import { humanize } from "../../utils/format.js";
import { findMeeting, findMeetingRequest, meetingAttendees } from "../communication/communication.repository.js";
import { findTask } from "../tasks/task.repository.js";
import { REPORT_LABELS } from "../reports/report.types.js";
import * as repo from "./notification.repository.js";
import { dmy, monthLabel, notifyInApp, type Portal } from "./inbox.service.js";

// Each event below sends its email (unchanged) and adds the in-app notification for the same people. Client users
// get the in-app one even when they have switched that email off: the switches control email only.

/** The same page in each staff portal; client users get `client` (or nothing). */
const staffPage = (admin: string, team: string, client: string | null = null) => (p: Portal) => (p === "admin" ? admin : p === "team" ? team : client);
const meetingPage = (id: number) => (p: Portal) => `/${p}/meetings/${id}`;
/** A client request, opened in each portal's request view. */
const requestPage = (id: number) => (p: Portal) => (p === "app" ? `/app/requests?request=${id}` : `/${p}/documents?request=${id}`);

async function safely(name: string, fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch (err) {
    logger.error({ err, notification: name }, "Notification failed");
  }
}

const taskRef = (t: { title: string; client_name: string; period: string; due_date: string | null }) => ({
  title: t.title,
  clientName: t.client_name,
  period: t.period,
  dueDate: t.due_date,
});

/** One-off task created, or a task handed to a new assignee. Not sent for bulk generation (too noisy). */
export const notifyTaskAssigned = (taskId: number, actor: { id: number; fullName: string }) =>
  safely("task-assigned", async () => {
    const task = await findTask(taskId);
    if (!task?.assignee_id || task.assignee_id === actor.id) return; // no e-mail to yourself
    const assignee = await repo.findActiveContact(task.assignee_id);
    if (!assignee) return;
    await notifyInApp([assignee.id], {
      event: `task-assigned/${taskId}/${assignee.id}`,
      category: "task",
      title: `New task: ${task.title}`,
      body: `${task.client_name} · assigned by ${actor.fullName}${task.due_date ? ` · due ${dmy(task.due_date)}` : ""}`,
      clientId: task.client_id,
      link: staffPage("/admin/tasks", "/team/tasks"),
    });
    const content = taskAssignedEmail({
      assigneeName: assignee.full_name,
      creatorName: actor.fullName,
      task: taskRef(task),
      description: task.description,
      checklistCount: task.checklist.length,
    });
    await sendMail({ to: assignee.email, ...content, idempotencyKey: `task-assigned/${taskId}/${task.assignee_id}` });
  });

/** Assignee submitted: tell the reviewer. */
export const notifyTaskSubmitted = (taskId: number) =>
  safely("task-submitted", async () => {
    const task = await findTask(taskId);
    if (!task || task.status !== "submitted") return;
    const [reviewer, submission] = await Promise.all([repo.findActiveContact(task.reviewer_id), repo.countReviews(taskId).then((n) => n + 1)]);
    if (!reviewer) return;
    await notifyInApp([reviewer.id], {
      event: `task-submitted/${taskId}/${submission}`,
      category: "review",
      title: `Ready for review: ${task.title}`,
      body: `${task.client_name} · submitted by ${task.assignee_name ?? "the assignee"}`,
      clientId: task.client_id,
      link: staffPage("/admin/reviews", "/team/reviews"),
    });
    const content = taskSubmittedEmail({ reviewerName: reviewer.full_name, assigneeName: task.assignee_name ?? "The assignee", task: taskRef(task) });
    await sendMail({ to: reviewer.email, ...content, idempotencyKey: `task-submitted/${taskId}/${submission}` });
  });

/** Reviewer decided: tell the assignee (with the comments when returned). */
export const notifyTaskReviewed = (taskId: number, review: { decision: "approved" | "returned"; comments: string | null; submissionNumber: number; reviewerName: string }) =>
  safely("task-reviewed", async () => {
    const task = await findTask(taskId);
    const assignee = await repo.findActiveContact(task?.assignee_id ?? null);
    if (!task || !assignee) return;
    await notifyInApp([assignee.id], {
      event: `task-reviewed/${taskId}/${review.submissionNumber}`,
      category: "review",
      title: review.decision === "approved" ? `Approved: ${task.title}` : `Returned for changes: ${task.title}`,
      body: review.decision === "returned" && review.comments ? `${review.reviewerName}: ${review.comments}` : `${task.client_name} · reviewed by ${review.reviewerName}`,
      clientId: task.client_id,
      link: staffPage("/admin/tasks", "/team/tasks"),
    });
    const content = taskReviewedEmail({ assigneeName: assignee.full_name, reviewerName: review.reviewerName, decision: review.decision, comments: review.comments, task: taskRef(task) });
    await sendMail({ to: assignee.email, ...content, idempotencyKey: `task-reviewed/${taskId}/${review.submissionNumber}` });
  });

/** New service invoice: tell the client's owners / approvers (if the client has portal users). */
export const notifyInvoiceIssued = (invoiceId: number) =>
  safely("invoice-issued", async () => {
    const invoice = await repo.findInvoiceForEmail(invoiceId);
    if (!invoice) return;
    const contacts = await repo.listBillingContacts(invoice.client_id);
    await notifyInApp(contacts.map((c) => c.id), {
      event: `invoice-issued/${invoiceId}`,
      category: "billing",
      title: `New invoice ${invoice.invoice_number}`,
      body: `₹${Number(invoice.total).toLocaleString("en-IN")} for ${monthLabel(invoice.period)} · due ${dmy(invoice.due_date)}`,
      clientId: invoice.client_id,
      link: "/app/billing",
    });
    for (const c of contacts) {
      const content = invoiceIssuedEmail({
        recipientName: c.full_name,
        clientName: invoice.client_name,
        invoiceNumber: invoice.invoice_number,
        period: invoice.period,
        amount: invoice.amount,
        gst: invoice.gst_amount,
        total: invoice.total,
        dueDate: invoice.due_date,
      });
      await sendMail({ to: c.email, ...content, idempotencyKey: `invoice-issued/${invoiceId}/${c.email}` });
    }
  });

/** Client uploaded a file for a request: tell whoever asked for it. */
export const notifyDocumentReceived = (requestedBy: number | null, d: { clientName: string; fileName: string; request: string; documentId: number; clientId?: number; requestId?: number }) =>
  safely("document-received", async () => {
    const to = await repo.findActiveContact(requestedBy);
    if (!to) return;
    await notifyInApp([to.id], {
      event: `document-received/${d.documentId}`,
      category: "document",
      title: `${d.clientName} uploaded ${d.fileName}`,
      body: `For: ${d.request}`,
      clientId: d.clientId ?? null,
      link: d.requestId ? requestPage(d.requestId) : staffPage("/admin/documents", "/team/documents"),
    });
    const content = documentReceivedEmail({ recipientName: to.full_name, clientName: d.clientName, fileName: d.fileName, request: d.request });
    await sendMail({ to: to.email, ...content, idempotencyKey: `document-received/${d.documentId}` });
  });

/** A client shared a Document Centre folder or file: tell each accountant newly given access. */
export const notifyShared = (userIds: number[], d: { kind: "folder" | "file"; clientName: string; name: string; sharedBy: string; key: string }) =>
  safely("shared-with-you", async () => {
    await notifyInApp(userIds, {
      event: `shared/${d.key}`,
      category: "document",
      title: `${d.sharedBy} shared a ${d.kind} with you`,
      body: `${d.name} · ${d.clientName}`,
      link: staffPage("/admin/documents", "/team/documents"),
    });
    for (const userId of userIds) {
      const to = await repo.findActiveContact(userId);
      if (!to) continue;
      const content = sharedWithYouEmail({ recipientName: to.full_name, clientName: d.clientName, kind: d.kind, name: d.name, sharedBy: d.sharedBy });
      await sendMail({ to: to.email, ...content, idempotencyKey: `shared/${d.key}/${userId}/${Date.now()}` });
    }
  });

/** Client decided an approval: tell the person who requested it. */
export const notifyApprovalDecided = (requestedBy: number | null, d: { approvalId: number; subject: string; clientName: string; decision: "approved" | "rejected"; comment: string | null; decidedBy: string }) =>
  safely("approval-decided", async () => {
    const to = await repo.findActiveContact(requestedBy);
    if (!to) return;
    await notifyInApp([to.id], {
      event: `approval-decided/${d.approvalId}`,
      category: "review",
      title: `${d.clientName} ${d.decision} “${d.subject}”`,
      body: d.comment ? `${d.decidedBy}: ${d.comment}` : `Decided by ${d.decidedBy}`,
      link: staffPage("/admin/client-approvals", "/team/approvals"),
    });
    const content = approvalDecidedEmail({ recipientName: to.full_name, clientName: d.clientName, subject: d.subject, decision: d.decision, comment: d.comment, decidedBy: d.decidedBy });
    await sendMail({ to: to.email, ...content, idempotencyKey: `approval-decided/${d.approvalId}` });
  });

/** Client wrote a message: tell the client's accounting team. */
export const notifyClientMessage = (clientId: number, d: { clientName: string; subject: string; body: string; author: string; threadId: number; messageId?: number; skipEmails?: string[] }) =>
  safely("client-message", async () => {
    const team = await repo.listClientTeamContacts(clientId);
    // skipEmails = people already told another way (e.g. @mentioned), same as the email.
    await notifyInApp(team.filter((m) => !d.skipEmails?.includes(m.email)).map((m) => m.id), {
      event: `client-message/${d.threadId}/${d.messageId ?? "first"}`,
      category: "message",
      title: `${d.author} (${d.clientName}) wrote: ${d.subject}`,
      body: d.body,
      clientId,
      link: staffPage("/admin/messages", "/team/messages"),
    });
    for (const m of team) {
      if (d.skipEmails?.includes(m.email)) continue;
      const content = clientMessageEmail({ recipientName: m.full_name, clientName: d.clientName, author: d.author, subject: d.subject, body: d.body });
      await sendMail({ to: m.email, ...content, idempotencyKey: `client-message/${d.threadId}/${d.messageId ?? "first"}/${m.email}` });
    }
  });

/** Proposal sent: the client's owners receive it (and see it in their portal). */
export const notifyProposalSent = (caseId: number) =>
  safely("proposal-sent", async () => {
    const p = await repo.findProposalForEmail(caseId);
    if (!p) return;
    const owners = await repo.listOwnerContacts(p.client_id);
    await notifyInApp(owners.map((o) => o.id), {
      event: `proposal-sent/${caseId}`,
      category: "billing",
      title: `Your proposal is ready: ${p.package_name}`,
      body: `₹${Number(p.fee).toLocaleString("en-IN")} · review and accept it in your portal`,
      clientId: p.client_id,
      link: "/app/packages",
    });
    for (const o of owners) {
      const content = proposalSentEmail({ recipientName: o.full_name, company: p.company, packageName: p.package_name, fee: Number(p.fee), billingCycle: p.billing_cycle, services: p.services?.split("||") ?? [], message: p.message, sentBy: p.sent_by });
      await sendMail({ to: o.email, ...content, idempotencyKey: `proposal-sent/${caseId}/${o.email}` });
    }
  });

/** Proposal accepted (in the portal or by staff): admins and the assessor hear, once each. */
export const notifyProposalAccepted = (caseId: number) =>
  safely("proposal-accepted", async () => {
    const p = await repo.findProposalForEmail(caseId);
    if (!p) return;
    const recipients: Omit<repo.Contact, "id">[] = await repo.listAdminContacts();
    if (p.assessor_email && !recipients.some((r) => r.email === p.assessor_email)) recipients.push({ email: p.assessor_email, full_name: p.assessor_name ?? "there" });
    await notifyInApp(recipients.map((r) => r.email), {
      event: `proposal-accepted/${caseId}`,
      category: "billing",
      title: `${p.company} accepted ${p.package_name}`,
      body: `Accepted by ${p.accepted_by ?? "the client"}${p.accepted_via === "client" ? " in the portal" : ""}`,
      clientId: p.client_id,
      link: staffPage("/admin/onboarding", "/team/clients"),
    });
    for (const r of recipients) {
      const content = proposalAcceptedEmail({ recipientName: r.full_name, company: p.company, packageName: p.package_name, fee: Number(p.fee), acceptedBy: p.accepted_by ?? "The client", inPortal: p.accepted_via === "client" });
      await sendMail({ to: r.email, ...content, idempotencyKey: `proposal-accepted/${caseId}/${r.email}` });
    }
  });

/** A company registered itself on the platform: every admin hears so someone picks up the assessment. */
export const notifyCompanyRegistered = (caseId: number) =>
  safely("company-registered", async () => {
    const r = await repo.findRegistrationForEmail(caseId);
    if (!r) return;
    const admins = await repo.listAdminContacts();
    await notifyInApp(admins.map((a) => a.id), {
      event: `company-registered/${caseId}`,
      category: "admin",
      title: `New company registered: ${r.company}`,
      body: `${r.owner_name} · ready for assessment`,
      clientId: r.client_id,
      link: "/admin/onboarding",
    });
    for (const a of admins) {
      const content = companyRegisteredEmail({ adminName: a.full_name, clientId: r.client_id, company: r.company, gstin: r.gstin, state: r.state, ownerName: r.owner_name, ownerEmail: r.owner_email });
      await sendMail({ to: a.email, ...content, idempotencyKey: `company-registered/${caseId}/${a.email}` });
    }
  });

/** An accountant asked for a payout: every admin hears so someone can approve it. */
export const notifyPayoutRequested = (payoutId: number) =>
  safely("payout-requested", async () => {
    const p = await repo.findPayoutForEmail(payoutId);
    if (!p || p.status !== "requested") return;
    const admins = await repo.listAdminContacts();
    const amount = `₹${Number(p.amount).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
    await notifyInApp(admins.map((a) => a.id), {
      event: `payout-requested/${payoutId}`,
      category: "billing",
      title: `Payout requested: ${p.full_name}`,
      body: amount,
      link: "/admin/payouts",
    });
    for (const a of admins) {
      const subject = `Payout requested: ${p.full_name} (${amount})`;
      const text = `Hi ${a.full_name},\n\n${p.full_name} requested a payout of ${amount}.\nReview it in Admin > Payouts.`;
      await sendMail({
        to: a.email,
        subject,
        html: `<p>Hi ${a.full_name},</p><p><strong>${p.full_name}</strong> requested a payout of <strong>${amount}</strong>.</p><p>Review it in <strong>Admin &gt; Payouts</strong>.</p>`,
        text,
        idempotencyKey: `payout-requested/${payoutId}/${a.email}`,
      });
    }
  });

/** An admin approved, paid or rejected an accountant's payout request: the accountant hears so. */
export const notifyPayoutDecided = (payoutId: number, decision: "approved" | "paid" | "rejected") =>
  safely("payout-decided", async () => {
    const p = await repo.findPayoutDecision(payoutId);
    if (!p || p.status !== decision) return;
    const amount = `₹${Number(p.amount).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
    const verb = decision === "approved" ? "approved" : decision === "paid" ? "paid" : "rejected";
    const title = `Payout ${verb}: ${amount}`;
    const extra = decision === "rejected" && p.rejected_reason ? ` Reason: ${p.rejected_reason}` : decision === "approved" ? " It will be paid soon." : "";
    await notifyInApp([p.user_id], { event: `payout-${decision}/${payoutId}`, category: "billing", title, body: p.rejected_reason && decision === "rejected" ? p.rejected_reason : amount, link: "/team/earnings" });
    const text = `Hi ${p.full_name},\n\nYour payout request of ${amount} was ${verb}.${extra}\nSee Earnings in your portal.`;
    await sendMail({
      to: p.email,
      subject: title,
      html: `<p>Hi ${p.full_name},</p><p>Your payout request of <strong>${amount}</strong> was <strong>${verb}</strong>.${extra.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</p><p>See <strong>Earnings</strong> in your portal.</p>`,
      text,
      idempotencyKey: `payout-${decision}/${payoutId}/${p.email}`,
    });
  });

/** An accountant submitted a registration: every admin hears so someone can approve it. */
export const notifyAccountantRegistrationPending = (d: { userId: number; name: string; email: string; role: string }) =>
  safely("accountant-registration-pending", async () => {
    const admins = await repo.listAdminContacts();
    await notifyInApp(admins.map((a) => a.id), {
      event: `accountant-registration/${d.userId}`,
      category: "admin",
      title: `Accountant registration pending: ${d.name}`,
      body: `Applied as ${humanize(d.role)}`,
      link: "/admin/accountants",
    });
    for (const a of admins) {
      const subject = `Accountant registration pending: ${d.name}`;
      const text = `Hi ${a.full_name},\n\n${d.name} (${d.email}) applied as ${humanize(d.role)}.\nReview and approve in Admin > Accountants.`;
      await sendMail({
        to: a.email,
        subject,
        html: `<p>Hi ${a.full_name},</p><p><strong>${d.name}</strong> (${d.email}) applied as <strong>${humanize(d.role)}</strong>.</p><p>Review and approve in <strong>Admin &gt; Accountants</strong>.</p>`,
        text,
        idempotencyKey: `accountant-registration/${d.userId}/${a.email}`,
      });
    }
  });

// — Staff → client delivery —
export const notifyDocumentRequested = (requestId: number, d: { clientId: number; requester: string; description: string; period: string | null; dueDate: string | null }) =>
  safely("document-requested", async () => {
    const clientName = await repo.findClientName(d.clientId);
    await notifyInApp((await repo.listClientContacts(d.clientId)).map((c) => c.id), {
      event: `document-requested/${requestId}`,
      category: "document",
      title: `Document requested: ${requestLabel(requestId, d.description)}`,
      body: `From ${d.requester}${d.dueDate ? ` · due ${dmy(d.dueDate)}` : ""}`,
      clientId: d.clientId,
      link: `/app/requests?request=${requestId}`,
    });
    for (const c of await repo.listClientContacts(d.clientId, "document_requests")) {
      const content = documentRequestedEmail({ recipientName: c.full_name, clientName, requester: d.requester, description: requestLabel(requestId, d.description), period: d.period, dueDate: d.dueDate });
      await sendMail({ to: c.email, ...content, idempotencyKey: `document-requested/${requestId}/${c.email}` });
    }
  });

/**
 * The day before an open document request is due: client users who have "Document requests" on get a reminder,
 * once per request. Run by the reminder job a few times a day; returns how many emails went out.
 */
export async function sendDocumentDueReminders() {
  let sent = 0;
  for (const r of await repo.documentRequestsDueTomorrow()) {
    await notifyInApp((await repo.listClientContacts(r.client_id)).map((c) => c.id), {
      event: `document-due/${r.id}/${r.due_date}`,
      category: "document",
      title: `Due tomorrow: ${requestLabel(r.id, r.description)}`,
      body: `Upload it in your portal by ${dmy(r.due_date)}`,
      clientId: r.client_id,
      link: `/app/requests?request=${r.id}`,
    });
    for (const c of await repo.listClientContacts(r.client_id, "document_requests")) {
      if (!(await repo.claimClientEmail("document-due", String(r.id), c.id))) continue;
      const content = documentDueSoonEmail({ recipientName: c.full_name, clientName: r.client_name, description: requestLabel(r.id, r.description), period: r.period, dueDate: r.due_date });
      const res = await sendMail({ to: c.email, ...content, idempotencyKey: `document-due/${r.id}/${c.email}`, once: true });
      if (res.sent) sent += 1;
      else await repo.releaseClientEmail("document-due", String(r.id), c.id);
    }
  }
  return sent;
}

/** A month was closed: client users who have "Monthly summary" on get a short summary, once per month. */
export const notifyMonthClosed = (clientId: number, period: string) =>
  safely("month-closed", async () => {
    const [clientName, s, contacts] = await Promise.all([repo.findClientName(clientId), repo.monthSummary(clientId, period), repo.listClientContacts(clientId, "monthly_summary")]);
    const reports = s.reportTypes.map((t) => REPORT_LABELS[t as keyof typeof REPORT_LABELS] ?? t);
    await notifyInApp((await repo.listClientContacts(clientId)).map((c) => c.id), {
      event: `month-closed/${clientId}/${period}`,
      category: "billing",
      title: `${monthLabel(period)} is closed`,
      body: `${s.tasksDone} task${s.tasksDone === 1 ? "" : "s"} completed${reports.length ? ` · ${reports.join(", ")}` : ""}`,
      clientId,
      link: "/app/reports",
    });
    for (const c of contacts) {
      // Reopening and closing the month again doesn't send a second summary.
      if (!(await repo.claimClientEmail("month-summary", `${clientId}/${period}`, c.id))) continue;
      const content = monthlySummaryEmail({ recipientName: c.full_name, clientName, period, tasksDone: s.tasksDone, openRequests: s.openRequests, reports });
      const res = await sendMail({ to: c.email, ...content, idempotencyKey: `month-summary/${clientId}/${period}/${c.email}` });
      if (!res.sent) await repo.releaseClientEmail("month-summary", `${clientId}/${period}`, c.id);
    }
  });

export const notifyReportPublished =(reportId: number, d: { clientId: number; reportLabel: string; period: string; summary: string | null }) =>
  safely("report-published", async () => {
    const clientName = await repo.findClientName(d.clientId);
    await notifyInApp((await repo.listClientContacts(d.clientId)).map((c) => c.id), {
      event: `report-published/${reportId}`,
      category: "billing",
      title: `New report: ${d.reportLabel} for ${monthLabel(d.period)}`,
      body: d.summary,
      clientId: d.clientId,
      link: "/app/reports",
    });
    for (const c of await repo.listClientContacts(d.clientId, "reports")) {
      const content = reportPublishedEmail({ recipientName: c.full_name, clientName, reportLabel: d.reportLabel, period: d.period, summary: d.summary });
      await sendMail({ to: c.email, ...content, idempotencyKey: `report-published/${reportId}/${c.email}` });
    }
  });

export const notifyApprovalRequested = (approvalId: number, d: { clientId: number; requester: string; subject: string; description: string | null }) =>
  safely("approval-requested", async () => {
    const clientName = await repo.findClientName(d.clientId);
    // Only people allowed to approve, as for the email.
    await notifyInApp((await repo.listClientContacts(d.clientId, undefined, true)).map((c) => c.id), {
      event: `approval-requested/${approvalId}`,
      category: "review",
      title: `Approval needed: ${d.subject}`,
      body: `From ${d.requester}${d.description ? ` · ${d.description}` : ""}`,
      clientId: d.clientId,
      link: "/app/approvals",
    });
    for (const c of await repo.listClientContacts(d.clientId, "approvals", true)) {
      const content = approvalRequestedEmail({ recipientName: c.full_name, clientName, requester: d.requester, subject: d.subject, description: d.description });
      await sendMail({ to: c.email, ...content, idempotencyKey: `approval-requested/${approvalId}/${c.email}` });
    }
  });

/** Invitations go to the meeting's attendees; client and staff attendees get links to their own portal. */
export const notifyMeetingScheduled = (meetingId: number, d: { clientId: number; organiser: string; title: string; when: string; link: string | null; attendees: { email: string; name: string; isClient: boolean }[] }) =>
  safely("meeting-scheduled", async () => {
    const clientName = await repo.findClientName(d.clientId);
    await notifyInApp(d.attendees.map((a) => a.email), {
      event: `meeting-scheduled/${meetingId}/${d.when}`,
      category: "meeting",
      title: `Meeting scheduled: ${d.title}`,
      body: `${d.when} · with ${d.organiser}`,
      clientId: d.clientId,
      link: meetingPage(meetingId),
    });
    for (const a of d.attendees) {
      const content = meetingScheduledEmail({ recipientName: a.name, clientName, organiser: d.organiser, title: d.title, when: d.when, link: d.link, forClient: a.isClient, recorded: isVideoRoomLink(d.link) });
      await sendMail({ to: a.email, ...content, idempotencyKey: `meeting-scheduled/${meetingId}/${a.email}` });
    }
  });

/** Accountanz's own video room (`…/join/<token>`), which is recorded; outside links (Meet, Zoom, Teams) are not. */
const isVideoRoomLink = (link: string | null) => Boolean(link && /\/join\/[0-9a-f]{16,}$/i.test(link));

/**
 * The video room was created after the invitation went out without a join link (Stream was down or not configured
 * when it was scheduled): everyone invited gets the link now.
 */
export const notifyMeetingLinkReady = (meetingId: number) =>
  safely("meeting-link-ready", async () => {
    const meeting = await findMeeting(meetingId);
    if (!meeting?.meeting_link || !meeting.upcoming) return;
    const when = istTime(`${meeting.starts_at.replace(" ", "T")}Z`);
    const attendees = await meetingAttendees(meeting.id, meeting.client_id);
    await notifyInApp(attendees.map((a) => a.email), {
      event: `meeting-link/${meetingId}`,
      category: "meeting",
      title: `Join link ready: ${meeting.title}`,
      body: when,
      clientId: meeting.client_id,
      link: meetingPage(meetingId),
    });
    for (const a of attendees) {
      const content = meetingScheduledEmail({
        recipientName: a.full_name ?? a.email,
        clientName: meeting.client_name,
        organiser: meeting.organiser ?? "Your accountant",
        title: meeting.title,
        when,
        link: meeting.meeting_link,
        forClient: a.is_client === 1,
        recorded: isVideoRoomLink(meeting.meeting_link),
        linkAdded: true,
      });
      await sendMail({ to: a.email, ...content, idempotencyKey: `meeting-link/${meetingId}/${a.email}` });
    }
  });

const istTime = (iso: string) => `${new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" })} IST`;

/** A client asked for a meeting: their team today hears; if nobody is assigned, the admins do. */
export const notifyMeetingRequested = (requestId: number) =>
  safely("meeting-requested", async () => {
    const r = await findMeetingRequest(requestId);
    if (!r) return;
    const team = await repo.listClientTeamContacts(r.client_id);
    const [recipients, path] = team.length ? [team, "/team/meetings"] : [await repo.listAdminContacts(), "/admin/meetings"];
    await notifyInApp(recipients.map((m) => m.id), {
      event: `meeting-requested/${requestId}`,
      category: "meeting",
      title: `${r.client_name} asked for a meeting`,
      body: `${r.requester ?? "Someone"}: ${r.topic}`,
      clientId: r.client_id,
      link: (p) => `/${p}/meetings`,
    });
    for (const m of recipients) {
      const content = meetingRequestedEmail({
        recipientName: m.full_name,
        clientName: r.client_name,
        requester: r.requester ?? "Someone",
        topic: r.topic,
        notes: r.notes,
        times: r.preferred_times.map(istTime),
        durationMinutes: r.duration_minutes,
        path,
      });
      await sendMail({ to: m.email, ...content, idempotencyKey: `meeting-requested/${requestId}/${m.email}` });
    }
  });

/** The team declined a meeting request: the person who asked hears why. */
export const notifyMeetingRequestDeclined = (requestId: number, d: { clientId: number; requestedBy: number | null; topic: string; decidedBy: string; reason: string }) =>
  safely("meeting-request-declined", async () => {
    const to = await repo.findActiveContact(d.requestedBy);
    if (!to) return;
    await notifyInApp([to.id], {
      event: `meeting-request-declined/${requestId}`,
      category: "meeting",
      title: `Meeting request declined: ${d.topic}`,
      body: `${d.decidedBy}: ${d.reason}`,
      clientId: d.clientId,
      link: (p) => `/${p}/meetings`,
    });
    const content = meetingRequestDeclinedEmail({ recipientName: to.full_name, topic: d.topic, decidedBy: d.decidedBy, reason: d.reason });
    await sendMail({ to: to.email, ...content, idempotencyKey: `meeting-request-declined/${requestId}/${to.email}` });
  });

/** Everyone who was invited (except whoever cancelled) hears that the meeting is off. */
export const notifyMeetingCancelled = (meetingId: number, d: { clientId: number; cancelledBy: string; title: string; when: string; attendees: { email: string; name: string; isClient: boolean }[] }) =>
  safely("meeting-cancelled", async () => {
    const clientName = await repo.findClientName(d.clientId);
    await notifyInApp(d.attendees.map((a) => a.email), {
      event: `meeting-cancelled/${meetingId}`,
      category: "meeting",
      title: `Meeting cancelled: ${d.title}`,
      body: `${d.when} · cancelled by ${d.cancelledBy}`,
      clientId: d.clientId,
      link: (p) => `/${p}/meetings`,
    });
    for (const a of d.attendees) {
      const content = meetingCancelledEmail({ recipientName: a.name, clientName, cancelledBy: d.cancelledBy, title: d.title, when: d.when, forClient: a.isClient });
      await sendMail({ to: a.email, ...content, idempotencyKey: `meeting-cancelled/${meetingId}/${a.email}` });
    }
  });

/** Someone was @mentioned: each person mentioned (never the author) gets a "mentioned you" email. */
export const notifyMentioned = (d: { clientId: number; threadId: number; messageId: number; authorId: number; author: string; subject: string; body: string; mentioned: { user_id: number; full_name: string; email: string; kind: "team" | "client" }[] }) =>
  safely("mentioned", async () => {
    if (!d.mentioned.length) return;
    const clientName = await repo.findClientName(d.clientId);
    await notifyInApp(d.mentioned.filter((p) => p.user_id !== d.authorId).map((p) => p.user_id), {
      event: `mentioned/${d.messageId}`,
      category: "message",
      title: `${d.author} mentioned you: ${d.subject}`,
      body: d.body,
      clientId: d.clientId,
      link: staffPage("/admin/messages", "/team/messages", `/app/messages?thread=${d.threadId}`),
    });
    for (const p of d.mentioned) {
      if (p.user_id === d.authorId) continue;
      const content = mentionedEmail({ recipientName: p.full_name, clientName, author: d.author, subject: d.subject, body: d.body, forClient: p.kind === "client" });
      await sendMail({ to: p.email, ...content, idempotencyKey: `mentioned/${d.messageId}/${p.email}` });
    }
  });

/** Staff wrote in a thread: client threads reach the client's users, internal threads reach the staff involved. */
export const notifyTeamMessage = (d: { clientId: number; threadId: number; messageId: number; authorId: number; author: string; subject: string; body: string; visibility: "client" | "internal"; skipEmails?: string[] }) =>
  safely("team-message", async () => {
    const clientName = await repo.findClientName(d.clientId);
    const forClient = d.visibility === "client";
    const recipients = forClient ? await repo.listClientContacts(d.clientId) : await repo.listThreadStaff(d.clientId, d.threadId);
    await notifyInApp(recipients.filter((r) => r.id !== d.authorId && !d.skipEmails?.includes(r.email)).map((r) => r.id), {
      event: `team-message/${d.messageId}`,
      category: "message",
      title: forClient ? `${d.author} replied: ${d.subject}` : `${d.author} (internal note): ${d.subject}`,
      body: d.body,
      clientId: d.clientId,
      link: staffPage("/admin/messages", "/team/messages", `/app/messages?thread=${d.threadId}`),
    });
    for (const r of recipients) {
      if (r.id === d.authorId || d.skipEmails?.includes(r.email)) continue;
      const content = teamMessageEmail({ recipientName: r.full_name, clientName, author: d.author, subject: d.subject, body: d.body, forClient });
      await sendMail({ to: r.email, ...content, idempotencyKey: `team-message/${d.messageId}/${r.email}` });
    }
  });

const SYNC_REASON_LABEL = {
  staff_limit: "Staff limit reached",
  role_not_included: "Role not included in the package",
  no_active_package: "No active package",
} as const;

/** Primary-space sync could not add some team members: tell the admins. Never throws. */
export const notifyWorkspaceSyncIssues = (spaceId: number, clientName: string, issues: { userName: string; reason: keyof typeof SYNC_REASON_LABEL }[]) =>
  safely("workspace-sync-issues", async () => {
    if (!issues.length) return;
    const admins = await repo.listAdminContacts();
    const list = issues.map((i) => ({ userName: i.userName, reasonLabel: SYNC_REASON_LABEL[i.reason] }));
    await notifyInApp(admins.map((a) => a.id), {
      event: `workspace-sync-issue/${spaceId}/${issues.map((i) => `${i.userName}:${i.reason}`).join(",")}`,
      category: "admin",
      title: `${clientName}: ${issues.length} team member${issues.length === 1 ? "" : "s"} couldn't be added to the workspace`,
      body: list.map((i) => `${i.userName} (${i.reasonLabel})`).join(", "),
      link: "/admin/workspace",
    });
    for (const a of admins) {
      const content = workspaceSyncIssueEmail({ recipientName: a.full_name, clientName, issues: list });
      await sendMail({ to: a.email, ...content, idempotencyKey: `workspace-sync-issue/${spaceId}/${issues.map((i) => i.userName).join(",")}/${a.email}` });
    }
  });

// — Client request conversations —
type RequestNote = { requestId: number; label: string; clientId: number; author: string; body: string; messageId: number };

/**
 * The client wrote on a request: its assignee hears about it (in-app and email). With nobody assigned, or an assignee
 * who has since left the client's team, the client's team is told instead, as for any client message.
 */
export const notifyRequestClientReply = (d: RequestNote & { clientName: string; assigneeId: number | null }) =>
  safely("request-client-reply", async () => {
    const onTeam = d.assigneeId ? (await eligibleAssignees(d.clientId)).some((a) => a.id === d.assigneeId) : false;
    const assignee = onTeam ? await repo.findActiveContact(d.assigneeId) : null;
    const to = assignee ? [assignee] : await repo.listClientTeamContacts(d.clientId);
    await notifyInApp(
      to.map((c) => c.id),
      { event: `request-message/${d.messageId}`, category: "message", title: `${d.author} (${d.clientName}) replied on ${d.label}`, body: d.body, clientId: d.clientId, link: requestPage(d.requestId) },
    );
    for (const c of to) {
      const content = clientMessageEmail({ recipientName: c.full_name, clientName: d.clientName, author: d.author, subject: d.label, body: d.body });
      await sendMail({ to: c.email, ...content, idempotencyKey: `request-message/${d.messageId}/${c.email}` });
    }
  });

/** Staff wrote on a request: the client's users hear about it, as for any staff reply. */
export const notifyRequestStaffReply = (d: RequestNote & { authorId: number }) =>
  safely("request-staff-reply", async () => {
    const clientName = await repo.findClientName(d.clientId);
    const to = (await repo.listClientContacts(d.clientId)).filter((c) => c.id !== d.authorId);
    await notifyInApp(
      to.map((c) => c.id),
      { event: `request-message/${d.messageId}`, category: "message", title: `${d.author} replied on ${d.label}`, body: d.body, clientId: d.clientId, link: requestPage(d.requestId) },
    );
    for (const c of to) {
      const content = teamMessageEmail({ recipientName: c.full_name, clientName, author: d.author, subject: d.label, body: d.body, forClient: true });
      await sendMail({ to: c.email, ...content, idempotencyKey: `request-message/${d.messageId}/${c.email}` });
    }
  });

/** A request was assigned to someone: they get an in-app notice (not when they assigned it to themself). */
export const notifyRequestAssigned = (d: { requestId: number; label: string; clientId: number; assigneeId: number; by: string; at: number }) =>
  safely("request-assigned", async () => {
    const to = await repo.findActiveContact(d.assigneeId);
    if (!to) return;
    const clientName = await repo.findClientName(d.clientId);
    await notifyInApp([to.id], {
      event: `request-assigned/${d.requestId}/${d.assigneeId}/${d.at}`,
      category: "document",
      title: `${d.by} assigned ${d.label} to you`,
      body: clientName,
      clientId: d.clientId,
      link: requestPage(d.requestId),
    });
  });
