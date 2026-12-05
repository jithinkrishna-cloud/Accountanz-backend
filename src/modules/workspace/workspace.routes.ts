import { Router } from "express";
import { idParam, validate } from "../../middleware/validate.js";
import * as controller from "./workspace.controller.js";
import { checklistQuerySchema, clientFilterQuerySchema, closingParamsSchema, readinessSchema } from "./workspace.validation.js";

/** Accountant workspace: /api/team/workspace. `client-options` is also mounted for admins (shared pickers). */
export const workspaceRoutes = Router();

workspaceRoutes.get("/dashboard", validate({ query: clientFilterQuerySchema }), controller.dashboard);
// Read-only: the signed-in person's accounting tasks and Workspace items together.
workspaceRoutes.get("/plate", validate({ query: clientFilterQuerySchema }), controller.plate);
workspaceRoutes.get("/clients", controller.clients);
workspaceRoutes.get("/client-options", controller.clientOptions);
workspaceRoutes.get("/clients/:id", validate({ params: idParam }), controller.client);
workspaceRoutes.get("/closing", validate({ query: checklistQuerySchema }), controller.checklist);
workspaceRoutes.put("/closing/:clientId/:period", validate({ params: closingParamsSchema, body: readinessSchema }), controller.setReadiness);
