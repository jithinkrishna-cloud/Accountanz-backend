import { Router, type Request, type Response } from "express";
import { authorize } from "../../middleware/authorize.js";
import { idParam, validate, type IdParam } from "../../middleware/validate.js";
import * as service from "./staff-role.service.js";
import { roleInputSchema } from "./staff-role.validation.js";

export const staffRoleRoutes = Router();

const id = (res: Response) => (res.locals.params as IdParam).id;

// Every admin sees the roles (Invite staff needs them); only super admins change them, as with Settings.
staffRoleRoutes.get("/", async (_req: Request, res: Response) => {
  res.json(await service.listRoles());
});
staffRoleRoutes.post("/", authorize("super_admin"), validate({ body: roleInputSchema }), async (req: Request, res: Response) => {
  res.status(201).json(await service.createRole(req.user!, req.body));
});
staffRoleRoutes.patch("/:id", authorize("super_admin"), validate({ params: idParam, body: roleInputSchema }), async (req: Request, res: Response) => {
  res.json(await service.updateRole(req.user!, id(res), req.body));
});
staffRoleRoutes.delete("/:id", authorize("super_admin"), validate({ params: idParam }), async (req: Request, res: Response) => {
  await service.deleteRole(req.user!, id(res));
  res.status(204).end();
});
