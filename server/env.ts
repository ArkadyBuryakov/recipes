import { z } from "zod";

const DEV_SECRET = "dev-secret-dev-secret-dev-secret-dev-secret";

const schema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    PORT: z.coerce.number().default(3000),
    PUBLIC_URL: z
      .url()
      .default("http://localhost:3000")
      .transform((v) => v.replace(/\/$/, "")),
    DATABASE_URL: z.string().default("postgres://recipes:recipes@localhost:5432/recipes"),
    BETTER_AUTH_SECRET: z.string().min(32).default(DEV_SECRET),
    // Login rate limiting; on by default in production (disabled by the e2e suite, which logs in repeatedly).
    AUTH_RATE_LIMIT: z.stringbool().optional(),
    ADMIN_EMAIL: z.email().optional(),
    ADMIN_PASSWORD: z.string().min(8).optional(),
    ADMIN_NAME: z.string().default("Admin"),
    S3_ENDPOINT: z.url().optional(),
    S3_REGION: z.string().default("nbg1"),
    S3_BUCKET: z.string().optional(),
    S3_ACCESS_KEY: z.string().optional(),
    S3_SECRET_KEY: z.string().optional(),
    VAPID_PUBLIC_KEY: z.string().optional(),
    VAPID_PRIVATE_KEY: z.string().optional(),
    VAPID_SUBJECT: z.string().default("mailto:admin@example.com"),
    // Source import (ADR 0016). SECRETS_KEY encrypts per-user API keys: 32 random bytes, base64.
    SECRETS_KEY: z
      .string()
      .refine((v) => Buffer.from(v, "base64").length === 32, "SECRETS_KEY must be 32 bytes, base64")
      .optional(),
    EXTRACTOR_URL: z
      .url()
      .transform((v) => v.replace(/\/$/, ""))
      .optional(),
    EXTRACTOR_TOKEN: z.string().min(16).optional(),
    GEMINI_MODEL: z.string().default("gemini-flash-latest"),
    GROQ_BASE_URL: z.url().default("https://api.groq.com/openai/v1"),
    GEMINI_BASE_URL: z.url().default("https://generativelanguage.googleapis.com"),
  })
  .refine((e) => e.NODE_ENV !== "production" || e.BETTER_AUTH_SECRET !== DEV_SECRET, {
    message: "BETTER_AUTH_SECRET must be set in production",
    path: ["BETTER_AUTH_SECRET"],
  });

export type Env = z.infer<typeof schema>;

export const env: Env = schema.parse(process.env);
