import { z } from "zod";
import { execute, query, queryOne } from "../../database/connection.js";
import type { AuthUser } from "../../types/auth.types.js";
import { AppError } from "../../utils/app-error.js";
import { deleteFile, openFile, saveFile, type StoredFile } from "../../utils/file-storage.js";
import { optionalText } from "../../utils/zod-helpers.js";
import { recordAudit } from "../audit/audit.service.js";

export const QUALIFICATION_STATUSES = ["pending", "verified", "rejected"] as const;
export type QualificationStatus = (typeof QUALIFICATION_STATUSES)[number];

export const qualificationBodySchema = z.object({
  title: z.string().trim().min(2, "Enter the qualification").max(120),
  issued_by: optionalText(150),
  membership_no: optionalText(50),
  year_obtained: z
    .union([z.literal(""), z.coerce.number().int("Enter a year").min(1950, "Enter a year from 1950").max(new Date().getFullYear(), "That year is in the future")])
    .nullish()
    .transform((v) => (v === "" || v == null ? null : v)),
});
export type QualificationBody = z.infer<typeof qualificationBodySchema>;

export const verifyQualificationSchema = z
  .object({
    decision: z.enum(["verified", "rejected"]),
    note: optionalText(300),
  })
  .refine((v) => v.decision !== "rejected" || !!v.note, { message: "Say why it was rejected", path: ["note"] });
export type VerifyQualificationInput = z.infer<typeof verifyQualificationSchema>;

export const experienceSchema = z.object({
  experience_years: z.union([z.literal(""), z.coerce.number().int("Whole years").min(0).max(60)]).nullable().transform((v) => (v === "" ? null : v)),
});

export interface QualificationView {
  id: number;
  user_id: number;
  title: string;
  issued_by: string | null;
  membership_no: string | null;
  year_obtained: number | null;
  has_certificate: boolean;
  certificate_name: string | null;
  status: QualificationStatus;
  review_note: string | null;
  reviewed_at: string | null;
  created_at: string;
}

interface Row extends Omit<QualificationView, "has_certificate"> {
  certificate_key: string | null;
}

const SELECT = `SELECT id, user_id, title, issued_by, membership_no, year_obtained, certificate_key, certificate_name, status,
                       review_note, reviewed_at, created_at FROM staff_qualifications`;

const toView = ({ certificate_key, ...r }: Row): QualificationView => ({ ...r, has_certificate: !!certificate_key });

/** Certificates: PDF or an image, up to 10 MB. */
export const CERTIFICATE_UPLOAD = { maxMb: 10, extensions: ["pdf", "png", "jpg", "jpeg"], label: "The certificate", optional: true };

export async function listQualifications(userId: number): Promise<QualificationView[]> {
  const rows = await query<Row>(`${SELECT} WHERE user_id = ? ORDER BY FIELD(status, 'pending', 'verified', 'rejected'), created_at DESC`, [userId]);
  return rows.map(toView);
}

/** Staff add their own; each starts pending until an admin verifies it. */
export async function addQualification(actor: AuthUser, input: QualificationBody, file?: { originalname: string; buffer: Buffer; mimetype: string }) {
  const count = await queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM staff_qualifications WHERE user_id = ?`, [actor.id]);
  if (Number(count?.n ?? 0) >= 20) throw AppError.conflict("You can add up to 20 qualifications");
  const key = file ? await saveFile("staff-certificates", file.originalname, file.buffer, file.mimetype) : null;
  try {
    const r = await execute(
      `INSERT INTO staff_qualifications (user_id, title, issued_by, membership_no, year_obtained, certificate_key, certificate_name)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [actor.id, input.title, input.issued_by, input.membership_no, input.year_obtained, key, file ? file.originalname.slice(0, 255) : null],
    );
    await recordAudit(actor, { action: "Qualification added", entityType: "StaffQualification", entityId: r.insertId, details: input.title });
    const row = await queryOne<Row>(`${SELECT} WHERE id = ?`, [r.insertId]);
    return toView(row!);
  } catch (err) {
    await deleteFile(key);
    throw err;
  }
}

/** Staff remove their own (e.g. to re-add a corrected one). */
export async function removeQualification(actor: AuthUser, id: number) {
  const row = await queryOne<Row>(`${SELECT} WHERE id = ? AND user_id = ?`, [id, actor.id]);
  if (!row) throw AppError.notFound("Qualification");
  await execute(`DELETE FROM staff_qualifications WHERE id = ?`, [id]);
  await recordAudit(actor, { action: "Qualification removed", entityType: "StaffQualification", entityId: id, details: row.title });
  await deleteFile(row.certificate_key);
}

export async function verifyQualification(actor: AuthUser, id: number, input: VerifyQualificationInput) {
  const row = await queryOne<Row>(`${SELECT} WHERE id = ?`, [id]);
  if (!row) throw AppError.notFound("Qualification");
  await execute(
    `UPDATE staff_qualifications SET status = ?, review_note = ?, reviewed_by = ?, reviewed_at = NOW() WHERE id = ?`,
    [input.decision, input.decision === "rejected" ? input.note : null, actor.id, id],
  );
  await recordAudit(actor, {
    action: input.decision === "verified" ? "Qualification verified" : "Qualification rejected",
    entityType: "StaffQualification",
    entityId: id,
    details: `${row.title}${input.decision === "rejected" && input.note ? `: ${input.note}` : ""}`,
  });
  return toView((await queryOne<Row>(`${SELECT} WHERE id = ?`, [id]))!);
}

/** Only the owner and admins open a certificate (it is never shown to clients). */
export async function openCertificate(actor: AuthUser, id: number, admin: boolean): Promise<{ file: StoredFile; name: string }> {
  const row = await queryOne<Row>(`${SELECT} WHERE id = ?`, [id]);
  if (!row || (!admin && row.user_id !== actor.id) || !row.certificate_key) throw AppError.notFound("Certificate");
  return { file: await openFile(row.certificate_key), name: row.certificate_name ?? "certificate" };
}

export async function setExperience(actor: AuthUser, userId: number, years: number | null) {
  await execute(`UPDATE staff_profiles SET experience_years = ? WHERE user_id = ?`, [years, userId]);
  await recordAudit(actor, { action: "Experience updated", entityType: "User", entityId: userId, details: years == null ? "cleared" : `${years} years` });
  return { experience_years: years };
}

export async function myProfile(userId: number) {
  const p = await queryOne<{ experience_years: number | null; verification_status: string }>(
    `SELECT experience_years, verification_status FROM staff_profiles WHERE user_id = ?`,
    [userId],
  );
  return { experience_years: p?.experience_years ?? null, verification_status: p?.verification_status ?? "pending", qualifications: await listQualifications(userId) };
}

/** What clients see about their team: verified qualifications only, never certificates or rejected ones. */
export async function verifiedQualificationsFor(userIds: number[]) {
  if (!userIds.length) return new Map<number, { title: string; issued_by: string | null; membership_no: string | null; year_obtained: number | null }[]>();
  const rows = await query<{ user_id: number; title: string; issued_by: string | null; membership_no: string | null; year_obtained: number | null }>(
    `SELECT user_id, title, issued_by, membership_no, year_obtained FROM staff_qualifications
      WHERE status = 'verified' AND user_id IN (${userIds.map(() => "?").join(",")}) ORDER BY year_obtained IS NULL, year_obtained`,
    userIds,
  );
  const byUser = new Map<number, typeof rows>();
  for (const r of rows) byUser.set(r.user_id, [...(byUser.get(r.user_id) ?? []), r]);
  return byUser;
}
