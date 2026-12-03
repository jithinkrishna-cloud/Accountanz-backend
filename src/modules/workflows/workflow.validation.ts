import { z } from "zod";
import { RULES } from "../compliance/compliance.rules.js";
import { AppError } from "../../utils/app-error.js";
import { listQuerySchema } from "../../utils/pagination.js";
import {
  builtinNotices,
  CONDITION_FIELDS,
  DATE_WHEN,
  EVENTS,
  isNamedUser,
  LIMITS,
  MAX_DATE_OFFSET_DAYS,
  MODULES,
  OPERATORS,
  PLACEHOLDERS,
  PRIORITIES,
  recipientKeys,
  SET_FIELDS,
  TASK_STATUSES,
  TEAM_ROLES,
  type Module,
} from "./workflow.catalog.js";

// ── Shape (checked by zod) ──

const text = (max: number, what: string) => z.string().trim().min(1, `Enter the ${what}`).max(max, `The ${what} can be at most ${max} characters`);

const triggerSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("event"), event: z.string().min(1), to_status: z.enum(TASK_STATUSES).nullish() }),
  z.object({ type: z.literal("date"), when: z.enum(["before", "on", "after"]), days: z.number().int().min(0).max(MAX_DATE_OFFSET_DAYS) }),
]);

const conditionSchema = z.object({
  field: z.string().min(1),
  op: z.string().min(1),
  value: z.union([z.boolean(), z.number(), z.string(), z.array(z.union([z.string(), z.number()])).max(200)]),
});

const recipients = z.array(z.string()).min(1, "Choose who receives it").max(20);

const actionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("in_app"), recipients, title: text(LIMITS.title, "title"), body: z.string().trim().max(LIMITS.body, `The text can be at most ${LIMITS.body} characters`).default("") }),
  z.object({ type: z.literal("email"), recipients, subject: text(LIMITS.subject, "subject"), body: text(LIMITS.body, "email text") }),
  z.object({ type: z.literal("set_field"), field: z.string().min(1), value: z.string().min(1, "Choose the new value") }),
]);

export const ruleInputSchema = z.object({
  name: text(LIMITS.name, "rule name"),
  description: z.string().trim().max(LIMITS.description).nullish().transform((v) => v || null),
  module: z.enum(MODULES),
  trigger: triggerSchema,
  conditions: z.array(conditionSchema).max(LIMITS.conditions, `A rule can have at most ${LIMITS.conditions} conditions`).default([]),
  actions: z.array(actionSchema).min(1, "Add at least one action").max(LIMITS.actions, `A rule can have at most ${LIMITS.actions} actions`),
});
export type RuleInput = z.infer<typeof ruleInputSchema>;
export type Trigger = RuleInput["trigger"];
export type Condition = RuleInput["conditions"][number];
export type Action = RuleInput["actions"][number];
export type MessageAction = Extract<Action, { type: "in_app" | "email" }>;
export type SetFieldAction = Extract<Action, { type: "set_field" }>;
/** What a rule version stores (and a run executes). */
export type RuleDefinition = Omit<RuleInput, "description">;

export const ruleUpdateSchema = ruleInputSchema.extend({ version: z.number().int().positive() });
export const enabledSchema = z.object({ enabled: z.boolean() });

export const previewSchema = ruleInputSchema.pick({ module: true, trigger: true, conditions: true, actions: true }).extend({
  record_id: z.number().int().positive(),
});

export const recordSearchSchema = z.object({ module: z.enum(MODULES), q: listQuerySchema.shape.q });

// ── Meaning (checked against the catalog) ──

const PLACEHOLDER = /\{\{\s*([^{}]*?)\s*\}\}/g;
export const placeholdersIn = (s: string) => [...s.matchAll(PLACEHOLDER)].map((m) => m[1]!);
export const FILING_TYPES = RULES.map((r) => ({ key: r.code, label: r.name }));

/** The problems with a rule, by field path ("actions.1.title"). Empty when it can be saved. */
export function ruleProblems(r: Pick<RuleInput, "module" | "trigger" | "conditions" | "actions">): Record<string, string> {
  const problems: Record<string, string> = {};
  const add = (path: string, msg: string) => (problems[path] ??= msg);
  const m: Module = r.module;

  // Trigger
  const t = r.trigger;
  if (t.type === "event") {
    if (!EVENTS[m].some((e) => e.key === t.event)) add("trigger.event", EVENTS[m].length ? "Choose one of this module's events" : "This module has date triggers only in Phase 1");
    else if (t.event !== "status_changed" && t.to_status) add("trigger.to_status", "Only the status-changed trigger takes a status");
  } else {
    if (!DATE_WHEN[m].includes(t.when)) add("trigger.when", m === "invoice" ? "Invoice rules run after the due date (overdue) only" : "Choose before, on or after");
    if (t.when === "on" && t.days !== 0) add("trigger.days", "\"On the due date\" takes no days");
    if (t.when !== "on" && t.days < 1) add("trigger.days", "Enter at least 1 day");
  }

  // Conditions
  r.conditions.forEach((c, i) => {
    const field = CONDITION_FIELDS[m].find((f) => f.key === c.field);
    if (!field) return add(`conditions.${i}.field`, `"${c.field}" can't be tested on ${m === "request" ? "requests" : `${m}s`}`);
    if (!OPERATORS[field.kind].some((o) => o.key === c.op)) return add(`conditions.${i}.op`, `Choose how to compare ${field.label.toLowerCase()}`);
    const v = c.value;
    switch (field.kind) {
      case "ids":
        if (!Array.isArray(v) || !v.length || !v.every((x) => Number.isInteger(Number(x)) && Number(x) > 0)) add(`conditions.${i}.value`, `Choose at least one ${field.label.toLowerCase()}`);
        break;
      case "enum": {
        const options = field.key === "filing_type" ? FILING_TYPES.map((f) => f.key) : (field.options ?? []);
        if (!Array.isArray(v) || !v.length || !v.every((x) => options.includes(String(x)))) add(`conditions.${i}.value`, `Choose at least one ${field.label.toLowerCase()}`);
        break;
      }
      case "bool":
        if (typeof v !== "boolean") add(`conditions.${i}.value`, "Choose yes or no");
        break;
      case "period":
        if (typeof v !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(v)) add(`conditions.${i}.value`, "Enter a month like 2026-11");
        break;
      case "amount":
        if (typeof v !== "number" || !Number.isFinite(v) || v < 0) add(`conditions.${i}.value`, "Enter an amount of 0 or more");
        break;
    }
  });

  // Actions
  const allowedRecipients = recipientKeys(m);
  const blocked = r.trigger.type === "event" ? builtinNotices(m, r.trigger.event, "to_status" in r.trigger ? r.trigger.to_status : null) : [];
  const known = new Set(PLACEHOLDERS[m]);
  r.actions.forEach((a, i) => {
    if (a.type === "set_field") {
      const field = SET_FIELDS[m].find((f) => f.key === a.field);
      if (!field) return add(`actions.${i}.field`, m === "filing" || m === "invoice" ? "Rules can't change filings or invoices" : "Choose a field rules may change");
      if (field.kind === "priority" && !(PRIORITIES as readonly string[]).includes(a.value)) add(`actions.${i}.value`, "Choose a priority");
      if (field.kind === "assignee" && !/^user:\d+$/.test(a.value) && !(a.value.startsWith("role:") && (TEAM_ROLES as readonly string[]).includes(a.value.slice(5)))) {
        add(`actions.${i}.value`, "Choose a person, or a role on the client's team");
      }
      return;
    }
    const named = a.recipients.filter(isNamedUser);
    if (named.length > LIMITS.namedStaff) add(`actions.${i}.recipients`, `Name at most ${LIMITS.namedStaff} people; use a team role or "all admins" for more`);
    const unknown = a.recipients.find((x) => !isNamedUser(x) && !allowedRecipients.includes(x));
    if (unknown) add(`actions.${i}.recipients`, unknown.startsWith("client") && !unknown.startsWith("client_team") ? "Rules can't notify client users in Phase 1" : `"${unknown}" isn't a recipient for this module`);
    const clash = blocked.find((b) => b.recipient && a.recipients.includes(b.recipient) && b.channels.includes(a.type));
    if (clash) add(`actions.${i}.recipients`, `Already sent by the app: ${clash.text} Choose other people or another channel.`);
    const texts = a.type === "in_app" ? { title: a.title, body: a.body } : { subject: a.subject, body: a.body };
    for (const [k, s] of Object.entries(texts)) {
      const bad = placeholdersIn(s).find((p) => !known.has(p));
      if (bad !== undefined) add(`actions.${i}.${k}`, `Unknown placeholder {{${bad}}}. Pick one from the list.`);
    }
  });
  return problems;
}

/** Throws a 400 listing every problem; the message is the first one, so it says why. */
export function assertValidRule(r: Parameters<typeof ruleProblems>[0]) {
  const problems = ruleProblems(r);
  const entries = Object.entries(problems);
  if (!entries.length) return;
  throw new AppError("VALIDATION_ERROR", entries[0]![1], { formErrors: [], fieldErrors: Object.fromEntries(entries.map(([k, v]) => [k, [v]])) });
}
