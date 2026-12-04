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
  /** Personal workload on this client, separate from the client total: tasks I have to act on (not ones I have submitted), open tasks assigned to anyone else, tasks waiting for my review, tasks returned to me. */
  my_open_tasks: number;
  team_open_tasks: number;
  my_reviews: number;
  my_returned: number;
  /** Latest task change, file or message on the client (null when nothing yet). */
  last_activity: string | null;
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
  /** The client it concerns (accounting: always; workspace: the item's or its space's client, if any). */
  client_id: number | null;
  client_name: string | null;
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
