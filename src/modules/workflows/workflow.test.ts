import { describe, expect, it } from "vitest";
import { renderEmail, renderInApp } from "./workflow.actions.js";
import { conditionHolds, type RecordContext } from "./workflow.context.js";
import { daysToCheck, targetDueDate } from "./workflow.engine.js";
import { ruleInputSchema, ruleProblems, type RuleInput } from "./workflow.validation.js";

const base: RuleInput = {
  name: "Tell the CFO about urgent tasks",
  description: null,
  module: "task",
  trigger: { type: "event", event: "created" },
  conditions: [{ field: "priority", op: "in", value: ["urgent"] }],
  actions: [{ type: "in_app", recipients: ["client_team:cfo"], title: "Urgent: {{task.title}}", body: "For {{client.name}}, due {{task.due_date}}" }],
};
const rule = (over: Partial<RuleInput>) => ({ ...base, ...over });

describe("rule validation", () => {
  it("accepts a valid rule", () => {
    expect(ruleProblems(base)).toEqual({});
  });

  it("rejects unknown placeholders, and says which", () => {
    const p = ruleProblems(rule({ actions: [{ type: "email", recipients: ["admins"], subject: "Hi {{task.titel}}", body: "x" }] }));
    expect(p["actions.0.subject"]).toBe("Unknown placeholder {{task.titel}}. Pick one from the list.");
  });

  it("limits conditions to 10 and actions to 5, with a message that says so", () => {
    const eleven = Array.from({ length: 11 }, () => base.conditions[0]!);
    const r1 = ruleInputSchema.safeParse(rule({ conditions: eleven }));
    expect(r1.success).toBe(false);
    expect(r1.error!.issues[0]!.message).toBe("A rule can have at most 10 conditions");
    const six = Array.from({ length: 6 }, () => base.actions[0]!);
    const r2 = ruleInputSchema.safeParse(rule({ actions: six }));
    expect(r2.error!.issues[0]!.message).toBe("A rule can have at most 5 actions");
  });

  it("blocks recipient-and-channel combinations a built-in notice already covers", () => {
    const p = ruleProblems(rule({ trigger: { type: "event", event: "assigned" }, actions: [{ type: "email", recipients: ["task_assignee"], subject: "s", body: "b" }] }));
    expect(p["actions.0.recipients"]).toMatch(/^Already sent by the app: The assignee gets an in-app notice and an email/);
    // Another channel than the built-in one is fine: request assignment only sends an in-app notice.
    expect(ruleProblems({ ...base, module: "request", trigger: { type: "event", event: "assigned" }, conditions: [], actions: [{ type: "email", recipients: ["request_assignee"], subject: "s", body: "b" }] })).toEqual({});
    expect(ruleProblems({ ...base, module: "request", trigger: { type: "event", event: "assigned" }, conditions: [], actions: [{ type: "in_app", recipients: ["request_assignee"], title: "t", body: "" }] })["actions.0.recipients"]).toBeDefined();
  });

  it("keeps rules to staff, allowed fields and the module's triggers", () => {
    expect(ruleProblems(rule({ actions: [{ type: "in_app", recipients: ["client_owners"], title: "t", body: "" }] }))["actions.0.recipients"]).toBe("Rules can't notify client users in Phase 1");
    expect(ruleProblems(rule({ actions: [{ type: "set_field", field: "task_status", value: "approved" }] }))["actions.0.field"]).toBe("Choose a field rules may change");
    expect(ruleProblems(rule({ module: "filing", conditions: [], trigger: { type: "event", event: "created" } }))["trigger.event"]).toBe("This module has date triggers only in Phase 1");
    expect(ruleProblems(rule({ module: "invoice", conditions: [], actions: [{ type: "in_app", recipients: ["admins"], title: "t", body: "" }], trigger: { type: "date", when: "before", days: 3 } }))["trigger.when"]).toBe(
      "Invoice rules run after the due date (overdue) only",
    );
    expect(ruleProblems(rule({ actions: [{ type: "in_app", recipients: Array.from({ length: 11 }, (_, i) => `user:${i + 1}`), title: "t", body: "" }] }))["actions.0.recipients"]).toMatch(/at most 10 people/);
  });
});

describe("templates", () => {
  const ctx: RecordContext = {
    module: "task",
    id: 7,
    clientId: 1,
    clientName: "Acme <Traders> & Co",
    open: true,
    dueDate: null,
    fields: {},
    values: { "task.title": `<img src=x onerror="alert(1)">`, "task.due_date": "" },
    people: {},
    snapshot: {},
    label: "x",
  };
  const to = { full_name: "Priya Nair", portal: "team" as const };

  it("escapes values in emails, and shows missing values as —", () => {
    const e = renderEmail({ type: "email", recipients: ["admins"], subject: "{{task.title}}", body: "Hi {{recipient.first_name}},\n\n<b>{{task.title}}</b> for {{client.name}} is due {{task.due_date}}." }, ctx, to);
    expect(e.html).not.toContain("<img");
    expect(e.html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(e.html).toContain("&lt;b&gt;"); // the rule's own text is escaped too
    expect(e.html).toContain("Acme &lt;Traders&gt; &amp; Co");
    expect(e.html).toContain("is due —.");
    expect(e.text).toContain("Hi Priya,");
    expect(e.subject).toBe(`<img src=x onerror="alert(1)">`); // plain text: the mail client shows it as text
  });

  it("fills in-app notices with the recipient's own portal link", () => {
    const n = renderInApp({ type: "in_app", recipients: ["admins"], title: "{{task.title}} ({{client.name}})", body: "Open {{link}}" }, ctx, to);
    expect(n.title).toBe(`<img src=x onerror="alert(1)"> (Acme <Traders> & Co)`); // rendered as text by the bell
    expect(n.link).toBe("/team/tasks");
    expect(n.body).toMatch(/^Open http.*\/team\/tasks$/);
  });

  it("conditions: lists, yes/no, months and amounts", () => {
    const c = { ...ctx, fields: { priority: "urgent", assignee_team_role: ["bookkeeper", "reviewer"], has_reviewer: false, period: "2026-11", amount: 5000 } };
    expect(conditionHolds({ field: "priority", op: "in", value: ["high", "urgent"] }, c)).toBe(true);
    expect(conditionHolds({ field: "priority", op: "not_in", value: ["urgent"] }, c)).toBe(false);
    expect(conditionHolds({ field: "assignee_team_role", op: "in", value: ["reviewer"] }, c)).toBe(true);
    expect(conditionHolds({ field: "has_reviewer", op: "is", value: false }, c)).toBe(true);
    expect(conditionHolds({ field: "period", op: "before", value: "2026-12" }, c)).toBe(true);
    expect(conditionHolds({ field: "amount", op: "gte", value: 5000 }, c)).toBe(true);
    expect(conditionHolds({ field: "amount", op: "gte", value: 5000.01 }, c)).toBe(false);
  });
});

describe("daily date check (08:00 IST, 24-hour catch-up)", () => {
  const at = (ist: string) => new Date(`${ist}+05:30`);

  it("waits for 08:00 India time", () => {
    expect(daysToCheck(null, at("2026-12-03T07:59:00"))).toEqual([]);
    expect(daysToCheck(null, at("2026-12-03T08:00:00"))).toEqual([{ day: "2026-12-03", missed: false }]);
    expect(daysToCheck("2026-12-03", at("2026-12-03T23:00:00"))).toEqual([]);
  });

  it("catches up a day it missed within 24 hours, and records older ones as missed", () => {
    // Server down from 2 Dec 07:00 to 3 Dec 07:30: 2 Dec's check is still within its 24 hours.
    expect(daysToCheck("2026-12-01", at("2026-12-03T07:30:00"))).toEqual([{ day: "2026-12-02", missed: false }]);
    // Down until 3 Dec 09:00: 2 Dec's window has closed; 3 Dec runs.
    expect(daysToCheck("2026-12-01", at("2026-12-03T09:00:00"))).toEqual([
      { day: "2026-12-02", missed: true },
      { day: "2026-12-03", missed: false },
    ]);
    expect(daysToCheck("2026-11-01", at("2026-12-03T09:00:00"))).toHaveLength(8); // looks back a week at most
  });

  it("finds the due date each rule looks for", () => {
    expect(targetDueDate({ type: "date", when: "before", days: 2 }, "2026-12-30")).toBe("2027-01-01");
    expect(targetDueDate({ type: "date", when: "after", days: 1 }, "2026-12-01")).toBe("2026-11-30");
    expect(targetDueDate({ type: "date", when: "on", days: 0 }, "2026-12-03")).toBe("2026-12-03");
  });
});
