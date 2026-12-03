import { Router, type Request, type Response } from "express";
import { authorize } from "../../middleware/authorize.js";
import { idParam, validate, type IdParam } from "../../middleware/validate.js";
import * as service from "./workflow.service.js";
import { enabledSchema, previewSchema, recordSearchSchema, ruleInputSchema, ruleUpdateSchema, type RuleInput } from "./workflow.validation.js";

const id = (res: Response) => (res.locals.params as IdParam).id;

/** /api/admin/workflows: super admins and ops admins manage rules (the admin router already checks the role). */
export const workflowAdminRoutes = Router();

workflowAdminRoutes.get("/", async (_req, res) => void res.json({ items: await service.listRules() }));
workflowAdminRoutes.get("/catalog", async (_req, res) => void res.json(await service.getCatalog()));
workflowAdminRoutes.get("/records", validate({ query: recordSearchSchema }), async (_req: Request, res: Response) => {
  const q = res.locals.query as { module: Parameters<typeof service.searchRecords>[0]; q?: string };
  res.json({ items: await service.searchRecords(q.module, q.q) });
});
workflowAdminRoutes.post("/preview", validate({ body: previewSchema }), async (req, res) => void res.json(await service.previewRule(req.user!, req.body)));
workflowAdminRoutes.post("/", validate({ body: ruleInputSchema }), async (req, res) => void res.status(201).json(await service.createRule(req.user!, req.body as RuleInput)));
workflowAdminRoutes.get("/:id", validate({ params: idParam }), async (_req, res) => void res.json(await service.getRule(id(res))));
workflowAdminRoutes.put("/:id", validate({ params: idParam, body: ruleUpdateSchema }), async (req, res) => void res.json(await service.updateRule(req.user!, id(res), req.body)));
workflowAdminRoutes.patch("/:id/enabled", validate({ params: idParam, body: enabledSchema }), async (req, res) => void res.json(await service.setEnabled(req.user!, id(res), (req.body as { enabled: boolean }).enabled)));
workflowAdminRoutes.post("/:id/duplicate", validate({ params: idParam }), async (req, res) => void res.status(201).json(await service.duplicateRule(req.user!, id(res))));
workflowAdminRoutes.delete("/:id", validate({ params: idParam }), async (req, res) => {
  await service.deleteRule(req.user!, id(res));
  res.status(204).end();
});

/** /api/team/workflows: finance managers and CFOs can see the rules (in words), not change them. Bookkeepers can't. */
export const workflowTeamRoutes = Router();
workflowTeamRoutes.use(authorize("finance_manager", "cfo"));
workflowTeamRoutes.get("/", async (_req, res) => {
  const items = (await service.listRules()).map(({ trigger: _t, conditions: _c, actions: _a, problems: _p, ...r }) => r);
  res.json({ items });
});
