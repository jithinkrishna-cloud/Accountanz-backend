import { Router, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import { publicAccountants } from "../accountant-requests/accountant-request.repository.js";
import { AppError } from "../../utils/app-error.js";
import { listPackages } from "../packages/package.repository.js";
import { getSettings } from "../settings/settings.repository.js";

/**
 * Unauthenticated, read-only data for the public site. Keep everything here safe to show to anyone:
 * no personal contact details, rates or performance numbers. The firm's own published e-mail and phone (Settings) are the
 * one exception. An accountant's id appears only inside their URL slug.
 */
export const publicRoutes = Router();

publicRoutes.use(
  rateLimit({
    windowMs: 60 * 1000,
    limit: 60,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { error: { code: "RATE_LIMITED", message: "Too many requests. Please try again in a minute." } },
  }),
);

publicRoutes.get("/accountants", async (_req: Request, res: Response) => {
  res.setHeader("Cache-Control", "public, max-age=300");
  res.json({ items: await publicAccountants() });
});

/** One accountant by slug ("meera-joshi-7"). The slug must match the current name, so old or guessed links get a 404. */
export async function publicAccountantBySlug(slug: string) {
  const m = /^[a-z0-9-]{1,120}-(\d{1,10})$/.exec(slug);
  if (!m) throw AppError.notFound("Accountant");
  const [a] = await publicAccountants(Number(m[1]));
  if (!a || a.slug !== slug) throw AppError.notFound("Accountant");
  return a;
}

publicRoutes.get("/accountants/:slug", async (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "public, max-age=300");
  res.json(await publicAccountantBySlug(String(req.params.slug)));
});

/** Active packages as the public home page shows them: no ids or internal codes. */
export async function publicPackages() {
  const rows = await listPackages();
  return rows
    .filter((p) => p.is_active)
    .map((p) => ({
      name: p.name,
      description: p.description,
      monthly_fee: Number(p.monthly_fee),
      billing_cycle: p.billing_cycle,
      scope_notes: p.scope_notes,
      team_roles: parseRoles(p.team_roles),
      services: p.services.map((s) => s.name),
    }))
    .sort((a, b) => a.monthly_fee - b.monthly_fee);
}

function parseRoles(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === "string") {
    try {
      const p = JSON.parse(v);
      return Array.isArray(p) ? p.map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
}

publicRoutes.get("/packages", async (_req: Request, res: Response) => {
  res.setHeader("Cache-Control", "public, max-age=300");
  res.json({ items: await publicPackages() });
});

/** How to reach the firm, from Settings (the same details printed on invoices). Blank values stay null and are hidden. */
export async function publicContact() {
  const s = await getSettings();
  return { company_name: s.company_name, email: s.email || null, phone: s.phone || null };
}

publicRoutes.get("/contact", async (_req: Request, res: Response) => {
  res.setHeader("Cache-Control", "public, max-age=300");
  res.json(await publicContact());
});
