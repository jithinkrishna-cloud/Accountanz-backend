import { pipeline } from "node:stream/promises";
import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { multipartFields, singleFile } from "../../middleware/upload.js";
import { idParam, validate, type IdParam } from "../../middleware/validate.js";
import type { StoredFile } from "../../utils/file-storage.js";
import { optionalText } from "../../utils/zod-helpers.js";
import { cancelLeave, createLeave, listLeave, type LeaveInput } from "./staff.leave.js";
import * as q from "./staff.qualifications.js";

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Choose a date");
const leaveBodySchema = z.object({
  start_date: isoDate,
  end_date: isoDate,
  cover_user_id: z.coerce.number().int().positive("Choose who covers"),
  note: optionalText(300),
});
const leaveParams = z.object({ id: z.coerce.number().int().positive(), leaveId: z.coerce.number().int().positive() });

const idOf = (res: Response) => (res.locals.params as IdParam).id;

async function sendCertificate(res: Response, { file, name }: { file: StoredFile; name: string }) {
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  // PDFs and images open in a tab for checking; anything else downloads.
  if (/^(application\/pdf|image\/(png|jpe?g))$/i.test(file.contentType)) {
    res.setHeader("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(name)}`);
  } else res.attachment(name);
  res.type(file.contentType);
  if (Number.isFinite(file.size)) res.setHeader("Content-Length", String(file.size));
  await pipeline(file.stream, res);
}

/** /api/team/me: an accountant's own qualifications and experience. */
export const staffSelfRoutes = Router();

staffSelfRoutes.get("/profile", async (req: Request, res: Response) => {
  res.json(await q.myProfile(req.user!.id));
});
staffSelfRoutes.put("/experience", validate({ body: q.experienceSchema }), async (req: Request, res: Response) => {
  res.json(await q.setExperience(req.user!, req.user!.id, (req.body as z.infer<typeof q.experienceSchema>).experience_years));
});
staffSelfRoutes.post(
  "/qualifications",
  singleFile("certificate", q.CERTIFICATE_UPLOAD),
  multipartFields(q.qualificationBodySchema),
  async (req: Request, res: Response) => {
    res.status(201).json(await q.addQualification(req.user!, res.locals.body as q.QualificationBody, req.file));
  },
);
staffSelfRoutes.delete("/qualifications/:id", validate({ params: idParam }), async (req: Request, res: Response) => {
  await q.removeQualification(req.user!, idOf(res));
  res.status(204).end();
});
staffSelfRoutes.get("/qualifications/:id/certificate", validate({ params: idParam }), async (req: Request, res: Response) => {
  await sendCertificate(res, await q.openCertificate(req.user!, idOf(res), false));
});

/** Mounted at /api/admin/staff (admins only): verify qualifications, record leave with cover. */
export const staffAdminPeopleRoutes = Router();

staffAdminPeopleRoutes.get("/:id/qualifications", validate({ params: idParam }), async (_req: Request, res: Response) => {
  res.json(await q.listQualifications(idOf(res)));
});
staffAdminPeopleRoutes.post(
  "/qualifications/:id/verify",
  validate({ params: idParam, body: q.verifyQualificationSchema }),
  async (req: Request, res: Response) => {
    res.json(await q.verifyQualification(req.user!, idOf(res), req.body as q.VerifyQualificationInput));
  },
);
staffAdminPeopleRoutes.get("/qualifications/:id/certificate", validate({ params: idParam }), async (req: Request, res: Response) => {
  await sendCertificate(res, await q.openCertificate(req.user!, idOf(res), true));
});
staffAdminPeopleRoutes.put("/:id/experience", validate({ params: idParam, body: q.experienceSchema }), async (req: Request, res: Response) => {
  res.json(await q.setExperience(req.user!, idOf(res), (req.body as z.infer<typeof q.experienceSchema>).experience_years));
});

staffAdminPeopleRoutes.get("/:id/leave", validate({ params: idParam }), async (_req: Request, res: Response) => {
  res.json(await listLeave(idOf(res)));
});
staffAdminPeopleRoutes.post("/:id/leave", validate({ params: idParam, body: leaveBodySchema }), async (req: Request, res: Response) => {
  res.status(201).json(await createLeave(req.user!, idOf(res), req.body as LeaveInput));
});
staffAdminPeopleRoutes.delete("/:id/leave/:leaveId", validate({ params: leaveParams }), async (req: Request, res: Response) => {
  const p = res.locals.params as z.infer<typeof leaveParams>;
  res.json(await cancelLeave(req.user!, p.id, p.leaveId));
});
