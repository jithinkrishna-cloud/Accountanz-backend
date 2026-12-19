import { env } from "../config/env.js";
import { button, facts, layout, paragraph, plainText, type EmailContent } from "./layout.js";

/** E-mails for the compliance calendar: due reminders, the daily overdue digest, and "filed" for the client. */

const appUrl = (path: string) => `${env.APP_URL.replace(/\/+$/, "")}${path}`;
const date = (iso: string) => iso.split("-").reverse().join("-");

export interface FilingRef {
  clientName: string;
  ruleName: string;
  periodLabel: string;
  dueDate: string;
}

const whenText = (daysLeft: number) => (daysLeft <= 0 ? "today" : daysLeft === 1 ? "tomorrow" : `in ${daysLeft} days`);

export function complianceDueEmail(d: { recipientName: string; ownerName: string | null; filing: FilingRef; daysLeft: number; portal: "admin" | "team" }): EmailContent {
  const f = d.filing;
  const when = whenText(d.daysLeft);
  const url = appUrl(`/${d.portal}/compliance`);
  return {
    subject: `${d.daysLeft <= 0 ? "Due today" : `Due ${when}`}: ${f.ruleName} for ${f.clientName}`,
    html: layout({
      title: `${f.ruleName} is due ${when}`,
      preheader: `${f.clientName} · ${f.periodLabel} · due ${date(f.dueDate)}`,
      body:
        paragraph(`Hi ${d.recipientName},`) +
        paragraph(`${f.ruleName} for ${f.clientName} is due ${when}. Once it's filed, record the acknowledgement number in Accountanz.`) +
        facts([["Client", f.clientName], ["Filing", f.ruleName], ["Period", f.periodLabel], ["Due", date(f.dueDate)], ["Owner", d.ownerName ?? "Unassigned"]]) +
        button("Open Compliance", url),
    }),
    text: plainText(`Hi ${d.recipientName},`, `${f.ruleName} for ${f.clientName} (${f.periodLabel}) is due ${when} (${date(f.dueDate)}). Owner: ${d.ownerName ?? "unassigned"}.`, `Open Compliance: ${url}`),
  };
}

/** To a company owner: a filing their company files itself is coming up. */
export function clientFilingDueEmail(d: { recipientName: string; filing: FilingRef; daysLeft: number }): EmailContent {
  const f = d.filing;
  const when = whenText(d.daysLeft);
  const url = appUrl("/app/compliance");
  return {
    subject: `${d.daysLeft <= 0 ? "Due today" : `Due ${when}`}: ${f.ruleName} (${f.periodLabel})`,
    html: layout({
      title: `${f.ruleName} is due ${when}`,
      preheader: `${f.clientName} · ${f.periodLabel} · due ${date(f.dueDate)}`,
      body:
        paragraph(`Hi ${d.recipientName},`) +
        paragraph(`${f.ruleName} for ${f.clientName} is due ${when}. Your company files this one itself. Once it's filed, record the acknowledgement number in your portal so your accounting team can see it.`) +
        facts([["Company", f.clientName], ["Filing", f.ruleName], ["Period", f.periodLabel], ["Due", date(f.dueDate)]]) +
        button("Open Compliance", url),
    }),
    text: plainText(`Hi ${d.recipientName},`, `${f.ruleName} for ${f.clientName} (${f.periodLabel}) is due ${when} (${date(f.dueDate)}). Your company files this one itself; record the acknowledgement number in your portal once it's filed.`, `Open Compliance: ${url}`),
  };
}

export function complianceDigestEmail(d: { recipientName: string; items: (FilingRef & { ownerName: string | null; daysOverdue: number })[]; scope: "mine" | "all"; portal: "admin" | "team" }): EmailContent {
  const url = appUrl(`/${d.portal}/compliance`);
  const n = d.items.length;
  const rows = d.items.slice(0, 25).map((i): [string, string] => [`${i.clientName}: ${i.ruleName} ${i.periodLabel}`, `${i.daysOverdue} day${i.daysOverdue === 1 ? "" : "s"} overdue${d.scope === "all" ? ` · ${i.ownerName ?? "unassigned"}` : ""}`]);
  return {
    subject: `${n} overdue filing${n === 1 ? "" : "s"}${d.scope === "all" ? " across clients" : ""}`,
    html: layout({
      title: `${n} filing${n === 1 ? " is" : "s are"} overdue`,
      preheader: d.items.slice(0, 3).map((i) => `${i.ruleName} (${i.clientName})`).join(", "),
      body:
        paragraph(`Hi ${d.recipientName},`) +
        paragraph(d.scope === "all" ? "These filings are past their due date and not yet filed:" : "These filings you own are past their due date:") +
        facts(rows) +
        (n > 25 ? paragraph(`…and ${n - 25} more.`) : "") +
        button("Open Compliance", url),
    }),
    text: plainText(`Hi ${d.recipientName},`, ...rows.map(([a, b]) => `${a}: ${b}`), `Open Compliance: ${url}`),
  };
}

export function filingFiledEmail(d: { recipientName: string; filing: FilingRef; acknowledgementNo: string; filedOn: string }): EmailContent {
  const f = d.filing;
  const url = appUrl("/app/compliance");
  return {
    subject: `Filed: ${f.ruleName} for ${f.periodLabel}`,
    html: layout({
      title: `Your ${f.ruleName} has been filed`,
      preheader: `${f.periodLabel} · acknowledgement ${d.acknowledgementNo}`,
      body:
        paragraph(`Hi ${d.recipientName},`) +
        paragraph(`Your accounting team has filed ${f.ruleName} for ${f.periodLabel}.`) +
        facts([["Filing", f.ruleName], ["Period", f.periodLabel], ["Filed on", date(d.filedOn)], ["Acknowledgement", d.acknowledgementNo]]) +
        button("See your compliance", url),
    }),
    text: plainText(`Hi ${d.recipientName},`, `Your accounting team has filed ${f.ruleName} for ${f.periodLabel} on ${date(d.filedOn)}. Acknowledgement: ${d.acknowledgementNo}.`, `See your compliance: ${url}`),
  };
}

export function documentsReceivedForFilingEmail(d: { recipientName: string; filing: FilingRef }): EmailContent {
  const f = d.filing;
  const url = appUrl("/team/compliance");
  return {
    subject: `Documents received for ${f.ruleName} (${f.clientName})`,
    html: layout({
      title: "The client sent what you asked for",
      preheader: `${f.clientName} · ${f.ruleName} ${f.periodLabel} · due ${date(f.dueDate)}`,
      body:
        paragraph(`Hi ${d.recipientName},`) +
        paragraph(`${f.clientName} sent the documents requested for ${f.ruleName} (${f.periodLabel}). The filing is back in progress.`) +
        facts([["Client", f.clientName], ["Filing", f.ruleName], ["Period", f.periodLabel], ["Due", date(f.dueDate)]]) +
        button("Open Compliance", url),
    }),
    text: plainText(`Hi ${d.recipientName},`, `${f.clientName} sent the documents requested for ${f.ruleName} (${f.periodLabel}, due ${date(f.dueDate)}). The filing is back in progress.`, `Open Compliance: ${url}`),
  };
}
