export interface WorkspaceTask {
  id: number;
  title: string;
  client_id: number;
  client_name: string;
  period: string;
  status: string;
  due_date: string | null;
  overdue: 0 | 1;
}

export interface MyClientRow {
  id: number;
  name: string;
  legal_name: string;
  status: string;
  roles: string;
  package_name: string | null;
  open_tasks: number;
  overdue_tasks: number;
  open_requests: number;
  awaiting_reply: number;
  closing_status: "open" | "ready" | "closed";
}


/** One row of "Everything on my plate": an accounting task or a Workspace item, never a copy of either. */
export interface PlateRow {
  kind: "accounting" | "workspace";
  id: number;
  title: string;
  /** Client name (accounting) or space name (workspace). */
  context: string;
  space_key: string | null;
  item_key: string | null;
  /** assignee: theirs to do; reviewer: submitted and waiting for their review. */
  role: "assignee" | "reviewer";
  added_at: string;
  due_date: string | null;
  status: string;
  status_category: "todo" | "in_progress" | "done" | null;
  priority: string;
  due_state: "overdue" | "today" | "upcoming" | "none";
}
