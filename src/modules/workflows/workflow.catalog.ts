/**
 * What a workflow rule can be built from: triggers, condition fields, recipients, field updates and placeholders per
 * module, and the built-in notices each trigger already sends. One definition, used by save-time validation, the
 * engine, and (through GET /catalog) the rule editor. Spec: docs/specs/workflow-automation-phase1.md §3.
 */

export const MODULES = ["task", "request", "filing", "invoice"] as const;
export type Module = (typeof MODULES)[number];

export const MODULE_LABELS: Record<Module, string> = { task: "Tasks", request: "Client requests", filing: "Compliance filings", invoice: "Invoices" };

export const TASK_STATUSES = ["todo", "in_progress", "submitted", "returned", "approved"] as const;
export const PRIORITIES = ["low", "medium", "high", "urgent"] as const;
export const TEAM_ROLES = ["bookkeeper", "finance_manager", "cfo", "reviewer"] as const;
export const CLIENT_STATUSES = ["lead", "onboarding", "active", "paused", "exited"] as const;

export const TASK_STATUS_LABELS: Record<(typeof TASK_STATUSES)[number], string> = {
  todo: "To do",
  in_progress: "In progress",
  submitted: "Submitted for review",
  returned: "Returned",
  approved: "Approved",
};

// ── Triggers ──

export const EVENTS: Record<Module, { key: string; label: string }[]> = {
  task: [
    { key: "created", label: "Task created" },
    { key: "assigned", label: "Task assigned or reassigned" },
    { key: "status_changed", label: "Task status changed" },
    { key: "submitted", label: "Task submitted for review" },
    { key: "returned", label: "Task returned" },
    { key: "approved", label: "Task approved" },
  ],
  request: [
    { key: "created", label: "Request created" },
    { key: "assigned", label: "Request assigned" },
    { key: "client_replied", label: "Client replied on a request" },
    { key: "fulfilled", label: "Request fulfilled" },
    { key: "cancelled", label: "Request cancelled" },
  ],
  // Phase 1: filings and invoices have date triggers only.
  filing: [],
  invoice: [],
};

/** Date triggers: invoices only "after" (overdue). */
export const DATE_WHEN: Record<Module, ("before" | "on" | "after")[]> = {
  task: ["before", "on", "after"],
  request: ["before", "on", "after"],
  filing: ["before", "on", "after"],
  invoice: ["after"],
};
export const MAX_DATE_OFFSET_DAYS = 60;

// ── Conditions ──

export type FieldKind = "ids" | "enum" | "bool" | "period" | "amount";
export interface ConditionField {
  key: string;
  label: string;
  kind: FieldKind;
  /** enum: the allowed values. ids: where the editor gets its options from. */
  options?: readonly string[];
  source?: "clients" | "templates";
}

const CLIENT: ConditionField = { key: "client", label: "Client", kind: "ids", source: "clients" };

export const CONDITION_FIELDS: Record<Module, ConditionField[]> = {
  task: [
    CLIENT,
    { key: "client_status", label: "Client status", kind: "enum", options: CLIENT_STATUSES },
    { key: "priority", label: "Priority", kind: "enum", options: PRIORITIES },
    { key: "status", label: "Status", kind: "enum", options: TASK_STATUSES },
    { key: "period", label: "Period", kind: "period" },
    { key: "template", label: "Task template", kind: "ids", source: "templates" },
    { key: "assignee_team_role", label: "Assignee's team role", kind: "enum", options: TEAM_ROLES },
    { key: "has_reviewer", label: "Has a reviewer", kind: "bool" },
  ],
  request: [
    CLIENT,
    { key: "priority", label: "Priority", kind: "enum", options: PRIORITIES },
    { key: "linked_to_task", label: "Linked to a task", kind: "bool" },
    { key: "assignee_set", label: "Has an assignee", kind: "bool" },
  ],
  filing: [
    CLIENT,
    { key: "filing_type", label: "Filing type", kind: "enum" }, // options: the compliance rule codes (see options())
    { key: "handled_by", label: "Handled by", kind: "enum", options: ["team", "client"] },
  ],
  invoice: [CLIENT, { key: "amount", label: "Invoice total (₹)", kind: "amount" }],
};

export const OPERATORS: Record<FieldKind, { key: string; label: string }[]> = {
  ids: [
    { key: "in", label: "is any of" },
    { key: "not_in", label: "is none of" },
  ],
  enum: [
    { key: "in", label: "is any of" },
    { key: "not_in", label: "is none of" },
  ],
  bool: [{ key: "is", label: "is" }],
  period: [
    { key: "eq", label: "is" },
    { key: "before", label: "is before" },
    { key: "after", label: "is after" },
  ],
  amount: [
    { key: "gte", label: "is at least" },
    { key: "lte", label: "is at most" },
  ],
};

export const LIMITS = { conditions: 10, actions: 5, namedStaff: 10, enabledRules: 50, title: 150, subject: 150, body: 2000, name: 120, description: 500 } as const;

// ── Recipients (staff only in Phase 1: decision D1) ──

export const RECIPIENTS: Record<Module, { key: string; label: string }[]> = {
  task: [
    { key: "task_assignee", label: "Task assignee" },
    { key: "task_reviewer", label: "Task reviewer" },
  ],
  request: [
    { key: "request_assignee", label: "Request assignee" },
    { key: "request_creator", label: "Person who created the request" },
  ],
  filing: [{ key: "filing_owner", label: "Filing owner" }],
  invoice: [],
};
export const COMMON_RECIPIENTS = [
  { key: "client_team", label: "The client's whole team" },
  { key: "client_team:bookkeeper", label: "The client's bookkeeper" },
  { key: "client_team:finance_manager", label: "The client's finance manager" },
  { key: "client_team:cfo", label: "The client's CFO" },
  { key: "client_team:reviewer", label: "The client's reviewer" },
  { key: "admins", label: "All admins" },
] as const;

export const recipientKeys = (m: Module) => [...RECIPIENTS[m].map((r) => r.key), ...COMMON_RECIPIENTS.map((r) => r.key)];
/** Named staff: "user:<id>". */
export const isNamedUser = (r: string) => /^user:\d+$/.test(r);

// ── Field updates ──

export const SET_FIELDS: Record<Module, { key: string; label: string; kind: "priority" | "assignee" }[]> = {
  task: [
    { key: "task_priority", label: "Task priority", kind: "priority" },
    { key: "task_assignee", label: "Task assignee", kind: "assignee" },
  ],
  request: [
    { key: "request_priority", label: "Request priority", kind: "priority" },
    { key: "request_assignee", label: "Request assignee", kind: "assignee" },
  ],
  filing: [],
  invoice: [],
};

// ── Placeholders ──

const EVERYONE = ["recipient.first_name", "client.name", "link", "today"];
export const PLACEHOLDERS: Record<Module, string[]> = {
  task: [...EVERYONE, "task.title", "task.period", "task.due_date", "task.status", "task.priority", "task.assignee", "task.reviewer", "days_overdue", "days_left"],
  request: [...EVERYONE, "request.reference", "request.description", "request.due_date", "request.priority", "request.assignee", "days_overdue", "days_left"],
  filing: [...EVERYONE, "filing.name", "filing.period", "filing.due_date", "days_left"],
  invoice: [...EVERYONE, "invoice.number", "invoice.total", "invoice.due_date", "days_overdue"],
};

// ── Built-in notices (spec §6.2 / §6.3) ──

export type Channel = "in_app" | "email";
export interface BuiltinNotice {
  /** The recipient kind it goes to; null when it goes to client users, whom custom rules can't notify anyway. */
  recipient: string | null;
  channels: Channel[];
  text: string;
}

/** The built-in notices an event trigger already sends. Their recipient-and-channel combinations are blocked in rules. */
export function builtinNotices(module: Module, event: string, toStatus?: string | null): BuiltinNotice[] {
  const both: Channel[] = ["in_app", "email"];
  if (module === "task") {
    if (event === "created" || event === "assigned") return [{ recipient: "task_assignee", channels: both, text: "The assignee gets an in-app notice and an email (unless they did it themselves)." }];
    if (event === "submitted" || (event === "status_changed" && toStatus === "submitted")) return [{ recipient: "task_reviewer", channels: both, text: "The reviewer gets an in-app notice and an email." }];
    if (event === "returned" || event === "approved" || (event === "status_changed" && (toStatus === "returned" || toStatus === "approved"))) {
      return [{ recipient: "task_assignee", channels: both, text: "The assignee gets an in-app notice and an email with the review decision." }];
    }
    if (event === "status_changed" && !toStatus) {
      return [{ recipient: null, channels: both, text: "On submit, approve and return, the reviewer or assignee already gets a notice. Those people are skipped when this rule runs for those changes." }];
    }
  }
  if (module === "request") {
    if (event === "created") return [{ recipient: null, channels: both, text: "The client's users get an in-app notice and an email." }];
    if (event === "assigned") return [{ recipient: "request_assignee", channels: ["in_app"], text: "The new assignee gets an in-app notice (unless they assigned it to themselves)." }];
    if (event === "client_replied") {
      return [{ recipient: "request_assignee", channels: both, text: "The assignee gets an in-app notice and an email (with nobody assigned, the client's team does)." }];
    }
    if (event === "fulfilled") return [{ recipient: "request_creator", channels: both, text: "The person who created the request gets an in-app notice and an email." }];
  }
  return [];
}

export interface Catalog {
  modules: { key: Module; label: string }[];
  events: typeof EVENTS;
  dateWhen: typeof DATE_WHEN;
  taskStatuses: { key: string; label: string }[];
  conditionFields: typeof CONDITION_FIELDS;
  operators: typeof OPERATORS;
  recipients: typeof RECIPIENTS;
  commonRecipients: typeof COMMON_RECIPIENTS;
  setFields: typeof SET_FIELDS;
  placeholders: typeof PLACEHOLDERS;
  limits: typeof LIMITS;
  builtins: Record<string, BuiltinNotice[]>;
}

/** Everything the editor needs. Built-in notices are keyed "module/event" and "task/status_changed/<status>". */
export function catalog(): Catalog {
  const builtins: Record<string, BuiltinNotice[]> = {};
  for (const m of MODULES) {
    for (const e of EVENTS[m]) {
      builtins[`${m}/${e.key}`] = builtinNotices(m, e.key);
      if (e.key === "status_changed") for (const s of TASK_STATUSES) builtins[`${m}/${e.key}/${s}`] = builtinNotices(m, e.key, s);
    }
  }
  return {
    modules: MODULES.map((key) => ({ key, label: MODULE_LABELS[key] })),
    events: EVENTS,
    dateWhen: DATE_WHEN,
    taskStatuses: TASK_STATUSES.map((key) => ({ key, label: TASK_STATUS_LABELS[key] })),
    conditionFields: CONDITION_FIELDS,
    operators: OPERATORS,
    recipients: RECIPIENTS,
    commonRecipients: COMMON_RECIPIENTS,
    setFields: SET_FIELDS,
    placeholders: PLACEHOLDERS,
    limits: LIMITS,
    builtins,
  };
}
