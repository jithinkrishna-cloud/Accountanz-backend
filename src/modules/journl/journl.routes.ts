import { Router } from "express";
import { idParam, validate } from "../../middleware/validate.js";
import * as controller from "./journl.controller.js";
import { commentarySchema, connectBodySchema, resultParamsSchema, summaryQuerySchema, vouchersQuerySchema } from "./journl.validation.js";

/** Mounted at /api/admin/clients (admins only, enforced by adminRoutes). */
export const journlAdminRoutes = Router();

journlAdminRoutes.get("/:id/journl/connection", validate({ params: idParam }), controller.adminGetConnection);
journlAdminRoutes.post("/:id/journl/connect", validate({ params: idParam, body: connectBodySchema }), controller.adminConnect);
journlAdminRoutes.delete("/:id/journl/connection", validate({ params: idParam }), controller.adminDisconnect);

/**
 * Staff figures, mounted at /api/team/journl and /api/admin/journl. Every route checks access to the client first
 * (assigned staff today, or an admin); a client the person can't access is "not found".
 */
export const journlStaffRoutes = Router();

journlStaffRoutes.get("/clients/:id", validate({ params: idParam, query: summaryQuerySchema }), controller.staffSummary);
journlStaffRoutes.post("/clients/:id/refresh", validate({ params: idParam }), controller.staffRefresh);
journlStaffRoutes.get("/clients/:id/vouchers", validate({ params: idParam, query: vouchersQuerySchema }), controller.staffVouchers);
journlStaffRoutes.get("/clients/:id/results/:month", validate({ params: resultParamsSchema }), controller.staffResult);
journlStaffRoutes.put("/clients/:id/results/:month", validate({ params: resultParamsSchema, body: commentarySchema }), controller.staffSaveCommentary);
journlStaffRoutes.post("/clients/:id/results/:month/publish", validate({ params: resultParamsSchema }), controller.staffPublish);
journlStaffRoutes.post("/clients/:id/results/:month/withdraw", validate({ params: resultParamsSchema }), controller.staffWithdraw);
