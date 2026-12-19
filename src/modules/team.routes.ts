import { Router } from "express";
import { authenticate } from "../middleware/authenticate.js";
import { authorize } from "../middleware/authorize.js";
import { ACCOUNTANT_ROLES } from "../types/auth.types.js";
import { approvalRoutes } from "./approvals/approval.routes.js";
import { communicationRoutes } from "./communication/communication.routes.js";
import { meetingRoutes } from "./meetings/meeting.routes.js";
import { complianceRoutes } from "./compliance/compliance.routes.js";
import { documentRoutes } from "./documents/document.routes.js";
import { earningsRoutes } from "./payouts/earnings.routes.js";
import { reportRoutes } from "./reports/report.routes.js";
import { staffReviewRoutes } from "./reviews/review.routes.js";
import { staffTaskRoutes } from "./tasks/task.routes.js";
import { teamTimesheetRoutes } from "./timesheets/timesheet.routes.js";
import { workflowTeamRoutes } from "./workflows/workflow.routes.js";
import { journlStaffRoutes } from "./journl/journl.routes.js";
import { workspaceRoutes } from "./workspace/workspace.routes.js";
import { staffSelfRoutes } from "./staff/staff.people.routes.js";

/**
 * Accountant Workspace API: everything under /api/team requires a bookkeeper, finance manager or CFO.
 * Delivery routers (documents, reports, client approvals, communication) are shared with /api/admin.
 * Client-level access (active assignment today) is enforced per request in the services.
 */
export const teamRoutes = Router();

teamRoutes.use(authenticate, authorize(...ACCOUNTANT_ROLES));
teamRoutes.use("/me", staffSelfRoutes);
teamRoutes.use("/tasks", staffTaskRoutes);
teamRoutes.use("/timesheet", teamTimesheetRoutes);
teamRoutes.use("/earnings", earningsRoutes);
teamRoutes.use("/reviews", staffReviewRoutes);
teamRoutes.use("/workspace", workspaceRoutes);
teamRoutes.use("/journl", journlStaffRoutes);
teamRoutes.use("/documents", documentRoutes);
teamRoutes.use("/compliance", complianceRoutes);
teamRoutes.use("/reports", reportRoutes);
teamRoutes.use("/client-approvals", approvalRoutes);
teamRoutes.use("/communication", communicationRoutes);
teamRoutes.use("/meetings", meetingRoutes);
teamRoutes.use("/workflows", workflowTeamRoutes);
