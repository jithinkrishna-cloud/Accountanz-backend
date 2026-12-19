import type { AuditLogRow } from "../audit/audit.types.js";

export interface AdminDashboard {
  period: string; // YYYY-MM
  clients: { active: number; onboarding: number; paused: number };
  engagements: { active: number; draft: number; sent: number };
  tasks: { overdue: number; approved: number; total: number };
  reviews: { waiting: number; overTwoDays: number };
  revenue: { billed: number; outstanding: number; openInvoices: number };
  behindOnClosing: { client_id: number; client_name: string; approved: number; total: number }[];
  /** True once the period is past day 20, when "behind on closing" starts to apply. */
  closingCheckActive: boolean;
  /** Day of the month after which a client under 50% approved counts as behind. */
  closingCheckFromDay: number;
  /** Current-period closing progress of every active client, least approved first; total = 0 means no tasks yet. */
  closingProgress: { client_id: number; client_name: string; approved: number; in_review: number; total: number }[];
  latestAudit: AuditLogRow[];
  /** Compliance filings across all clients. */
  compliance: { overdue: number; week: number; waiting: number; unassigned: number; filed_month: number };
}
