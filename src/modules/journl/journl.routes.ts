import { Router } from "express";
import { idParam, validate } from "../../middleware/validate.js";
import * as controller from "./journl.controller.js";
import { connectBodySchema } from "./journl.validation.js";

/** Mounted at /api/admin/clients (admins only, enforced by adminRoutes). */
export const journlAdminRoutes = Router();

journlAdminRoutes.get("/:id/journl/connection", validate({ params: idParam }), controller.adminGetConnection);
journlAdminRoutes.post("/:id/journl/connect", validate({ params: idParam, body: connectBodySchema }), controller.adminConnect);
journlAdminRoutes.delete("/:id/journl/connection", validate({ params: idParam }), controller.adminDisconnect);
