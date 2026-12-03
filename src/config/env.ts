import "dotenv/config";
import { z } from "zod";

/** Base64 of exactly 32 bytes (an AES-256 key). */
export const journlTokenKeySchema = z
  .string()
  .refine((v) => /^[A-Za-z0-9+/]+={0,2}$/.test(v) && Buffer.from(v, "base64").length === 32, {
    message: "must be base64 that decodes to exactly 32 bytes",
  });

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(4000),
  APP_URL: z.url().default("http://localhost:30001"),
  /** Extra browser origins allowed by CORS besides APP_URL, comma-separated (e.g. a dev tunnel). */
  CORS_ORIGINS: z
    .string()
    .default("")
    .transform((v) => v.split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean))
    .pipe(z.array(z.url())),
  DB_HOST: z.string().min(1),
  DB_PORT: z.coerce.number().int().positive().default(3306),
  DB_USER: z.string().min(1),
  DB_PASSWORD: z.string(),
  DB_NAME: z.string().regex(/^[A-Za-z0-9_]+$/, "DB_NAME may only contain letters, digits and _"),
  JWT_ACCESS_SECRET: z.string().min(32, "JWT_ACCESS_SECRET must be at least 32 characters"),
  JWT_REFRESH_SECRET: z.string().min(32, "JWT_REFRESH_SECRET must be at least 32 characters"),
  ACCESS_TOKEN_TTL_MIN: z.coerce.number().int().positive().default(15),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(7),
  SEED_PASSWORD: z.string().optional(),
  /** Resend API key (use a sending-only key). Without it, e-mails are written to the log instead of sent. */
  RESEND_API_KEY: z.string().startsWith("re_").optional(),
  /** Sender. Until a domain is verified in Resend, only onboarding@resend.dev works (and only to the account owner). */
  MAIL_FROM: z.string().min(3).default("Accountanz <onboarding@resend.dev>"),
  /** Development only: deliver every e-mail to this address instead of the real recipient. */
  MAIL_REDIRECT_TO: z.email().optional(),
  /**
   * Development only: deliver every e-mail over SMTP to a local catcher such as Mailpit
   * (smtp://localhost:1025, inbox at http://localhost:8025). Takes priority over Resend; refused in production.
   */
  MAIL_SMTP_URL: z.url().refine((u) => u.startsWith("smtp://"), "MAIL_SMTP_URL must start with smtp://").optional(),
  /** Vercel Blob read-write token for the private file store (agreements, documents). Uploads fail without it. */
  BLOB_READ_WRITE_TOKEN: z.string().min(1).optional(),
  /** Easebuzz merchant credentials. Without them, "Pay now" says online payments aren't set up. */
  EASEBUZZ_KEY: z.string().min(1).optional(),
  EASEBUZZ_SALT: z.string().min(1).optional(),
  EASEBUZZ_ENV: z.enum(["test", "prod"]).default("test"),
  /**
   * Public base URL that reaches this API; Easebuzz posts the browser back to `<it>/api/payments/easebuzz/return`.
   * Unset = APP_URL, which works because the frontend forwards /api/* to this server.
   */
  API_PUBLIC_URL: z.url().optional(),
  /** Invoice OCR service (base URL incl. /api/v1, and its X-API-Key). Without both, invoices aren't read automatically. */
  OCR_BASE_URL: z.url().optional(),
  OCR_API_KEY: z.string().min(1).optional(),
  /** JournL read-only integration: API base URL (incl. /integration/v1), OAuth client credentials, and the base64 32-byte key that encrypts stored refresh tokens. Without all four, JournL is off. */
  JOURNL_API_BASE_URL: z.url().optional(),
  JOURNL_CLIENT_ID: z.string().min(1).optional(),
  JOURNL_CLIENT_SECRET: z.string().min(1).optional(),
  JOURNL_TOKEN_KEY: journlTokenKeySchema.optional(),
  STREAM_API_KEY: z.string().min(1).optional(),
  STREAM_API_SECRET: z.string().min(1).optional(),
  STREAM_WEBHOOK_SECRET: z.string().min(1).optional(),
  NEXT_PUBLIC_STREAM_API_KEY: z.string().min(1).optional(),
  /** Web Push keys (npx web-push generate-vapid-keys). Without them, meeting alerts only reach open tabs. */
  VAPID_PUBLIC_KEY: z.string().min(1).optional(),
  VAPID_PRIVATE_KEY: z.string().min(1).optional(),
  VAPID_SUBJECT: z.string().min(1).default("mailto:support@accountanz.in"),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error("Invalid environment configuration:\n" + z.prettifyError(parsed.error));
  process.exit(1);
}

if (parsed.data.NODE_ENV === "production" && parsed.data.MAIL_SMTP_URL) {
  console.error("Invalid environment configuration:\nMAIL_SMTP_URL is for development only; unset it in production.");
  process.exit(1);
}

export const env = parsed.data;
export const isProd = env.NODE_ENV === "production";
