import { Router } from "express";
import { idParam, validate } from "../../middleware/validate.js";
import * as controller from "./payout.controller.js";
import { historyQuerySchema, markPaidSchema, minimumSchema, rejectSchema } from "./payout.validation.js";

export const payoutRoutes = Router();

payoutRoutes.get("/", validate({ query: historyQuerySchema }), controller.list);
payoutRoutes.put("/minimum", validate({ body: minimumSchema }), controller.setMinimum);
payoutRoutes.post("/:id/approve", validate({ params: idParam }), controller.approve);
payoutRoutes.post("/:id/mark-paid", validate({ params: idParam, body: markPaidSchema }), controller.markPaid);
payoutRoutes.post("/:id/reject", validate({ params: idParam, body: rejectSchema }), controller.reject);
