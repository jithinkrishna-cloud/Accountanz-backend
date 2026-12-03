import type { Priority } from "../../utils/priority.js";
export const DOCUMENT_CATEGORIES = ["sales_invoice", "purchase_bill", "receipt", "bank_statement", "gst", "other"] as const;
export type DocumentCategory = (typeof DOCUMENT_CATEGORIES)[number];

export const DOCUMENT_STATUSES = ["new", "reviewed", "rejected"] as const;
export type DocumentStatus = (typeof DOCUMENT_STATUSES)[number];

export interface DocumentRow {
  id: number;
  client_id: number;
  client_name: string;
  category: DocumentCategory;
  period: string | null;
  file_name: string;
  file_path: string;
  mime_type: string | null;
  status: DocumentStatus;
  uploaded_by_email: string | null;
  uploaded_by_name: string | null;
  from_client: 0 | 1;
  request_id: number | null;
  task_id: number | null;
  folder_id: number | null;
  uploaded_by_id: number | null;
  created_at: string;
  /** Invoice reading (OCR); null = not read. */
  extraction_status: "queued" | "processing" | "ready" | "verified" | "failed" | "discarded" | null;
}

export const REQUEST_STATUSES = ["open", "fulfilled", "cancelled"] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];

export interface DocumentRequestRow {
  id: number;
  /** "CR-10042", derived from the id. */
  reference: string;
  client_id: number;
  client_name: string;
  description: string;
  requested_by_email: string | null;
  due_date: string | null;
  period: string | null;
  status: RequestStatus;
  priority: Priority;
  /** The staff member handling the request (null = unassigned). */
  assignee_id: number | null;
  assignee_name: string | null;
  /** Messages in the request's conversation. */
  messages: number;
  task_id: number | null;
  task_title: string | null;
  /** The request's folder ("Nov 2026 / Bank statements"); null when it was deleted or predates request folders. */
  folder_id: number | null;
  created_at: string;
}

export interface RequestMessage {
  id: number;
  body: string;
  created_at: string;
  author: string | null;
  author_id: number | null;
  from_client: 0 | 1;
}
