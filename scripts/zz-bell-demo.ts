import { pool } from "../src/database/connection.js";
import { notifyInApp } from "../src/modules/notifications/inbox.service.js";
import { notifyDocumentRequested, notifyApprovalRequested, notifyReportPublished } from "../src/modules/notifications/notification.service.js";

// Real event functions (client side) + direct notices for the admin, all keyed "zzdemo" so they can be removed.
await notifyDocumentRequested(990001, { clientId: 1, requester: "Arun Menon", description: "Bank statement for November (HDFC current account)", period: "2026-11", dueDate: "2026-12-06" });
await notifyApprovalRequested(990002, { clientId: 1, requester: "Arun Menon", subject: "GSTR-3B for November 2026", description: "Net tax payable ₹48,210" });
await notifyReportPublished(990003, { clientId: 1, reportLabel: "Profit & loss", period: "2026-11", summary: "Revenue up 12% on October." });
const admin = [1];
await notifyInApp(admin, { event: "zzdemo/1", category: "review", title: "Ready for review: Bank reconciliation", body: "ABC Traders · submitted by Arun Menon", clientId: 1, link: "/admin/reviews" });
await notifyInApp(admin, { event: "zzdemo/2", category: "message", title: "Anil Thomas (ABC Traders) wrote: GST query", body: "Can you confirm whether the November invoices from Kochi are included?", clientId: 1, link: "/admin/messages" });
await notifyInApp(admin, { event: "zzdemo/3", category: "compliance", title: "GSTR-1 2026-11 is due in 2 days", body: "ABC Traders · due 2026-12-11", clientId: 1, link: "/admin/compliance" });
await notifyInApp(admin, { event: "zzdemo/4", category: "admin", title: "New company registered: Sharma Traders", body: "Ravi Sharma · ready for assessment", link: "/admin/onboarding" });
await pool.query(`UPDATE notifications SET created_at = UTC_TIMESTAMP() - INTERVAL 26 HOUR WHERE event_key = 'zzdemo/4'`);
await pool.query(`UPDATE notifications SET created_at = UTC_TIMESTAMP() - INTERVAL 2 HOUR WHERE event_key = 'zzdemo/3'`);
const [rows] = await pool.query(`SELECT user_id, event_key, link FROM notifications WHERE event_key LIKE 'zzdemo/%' OR event_key LIKE '%/99000_'`);
console.log(rows);
await pool.end();
