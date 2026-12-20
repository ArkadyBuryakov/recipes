import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Db } from "./db/client";
import { userSecrets } from "./db/schema";
import { env } from "./env";
import { DomainError } from "./errors";

/** Per-user API keys for source import (ADR 0016). */
export const SECRET_KINDS = ["groq", "gemini"] as const;
export type SecretKind = (typeof SECRET_KINDS)[number];

export type KeyCheck = "ok" | "invalid" | "rate_limited" | "unreachable";

export type SecretStatus = {
  last4: string;
  updatedAt: string;
  lastCheck: KeyCheck | null;
  lastCheckAt: string | null;
  lastUsedAt: string | null;
  lastError: string | null;
};

type Fetch = (input: Request, init?: RequestInit) => Promise<Response>;

/**
 * The encryption key: SECRETS_KEY, or outside production a key derived from BETTER_AUTH_SECRET so that dev and
 * test work without extra setup. Null in production without SECRETS_KEY: keys can't be stored.
 */
export function secretsKey(): Buffer | null {
  if (env.SECRETS_KEY) return Buffer.from(env.SECRETS_KEY, "base64");
  if (env.NODE_ENV === "production") return null;
  return createHash("sha256").update(`recipes-dev-secrets:${env.BETTER_AUTH_SECRET}`).digest();
}

/** AES-256-GCM. `aad` binds the ciphertext to its row (user id + kind), so it can't be moved to another user. */
export function seal(key: Buffer, plaintext: string, aad: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad));
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final(), cipher.getAuthTag()]);
  return { ciphertext: body.toString("base64"), iv: iv.toString("base64") };
}

export function unseal(key: Buffer, sealed: { ciphertext: string; iv: string }, aad: string): string {
  const body = Buffer.from(sealed.ciphertext, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "base64"));
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(body.subarray(body.length - 16));
  return Buffer.concat([decipher.update(body.subarray(0, body.length - 16)), decipher.final()]).toString(
    "utf8",
  );
}

/** A free call that only succeeds with a valid key (list models). */
export async function checkKey(kind: SecretKind, value: string, fetchFn: Fetch = fetch): Promise<KeyCheck> {
  const req =
    kind === "groq"
      ? new Request(`${env.GROQ_BASE_URL}/models`, { headers: { Authorization: `Bearer ${value}` } })
      : new Request(`${env.GEMINI_BASE_URL}/v1beta/models?pageSize=1`, {
          headers: { "x-goog-api-key": value },
        });
  try {
    const res = await fetchFn(req, { signal: AbortSignal.timeout(10_000) });
    await res.body?.cancel();
    if (res.ok) return "ok";
    if (res.status === 429) return "rate_limited";
    if (res.status === 400 || res.status === 401 || res.status === 403) return "invalid";
    return "unreachable";
  } catch {
    return "unreachable";
  }
}

const KEY_FORMAT = /^[\w.~+/=-]{16,300}$/;

export class SecretService {
  constructor(
    private readonly db: Db,
    private readonly key: Buffer | null = secretsKey(),
    private readonly fetchFn: Fetch = fetch,
  ) {}

  /** False in production without SECRETS_KEY. */
  get available() {
    return this.key !== null;
  }

  async status(userId: string): Promise<Record<SecretKind, SecretStatus | null>> {
    const rows = await this.db.select().from(userSecrets).where(eq(userSecrets.userId, userId));
    const out: Record<SecretKind, SecretStatus | null> = { groq: null, gemini: null };
    for (const r of rows)
      out[r.kind] = {
        last4: r.last4,
        updatedAt: r.updatedAt.toISOString(),
        lastCheck: (r.lastCheck as KeyCheck | null) ?? null,
        lastCheckAt: r.lastCheckAt?.toISOString() ?? null,
        lastUsedAt: r.lastUsedAt?.toISOString() ?? null,
        lastError: r.lastError,
      };
    return out;
  }

  /** Checks the key with the provider first; an invalid key is not stored. */
  async set(userId: string, kind: SecretKind, raw: string): Promise<KeyCheck> {
    const key = this.requireKey();
    const value = raw.trim();
    if (!KEY_FORMAT.test(value)) throw new DomainError("validation", "That doesn't look like an API key");
    const check = await checkKey(kind, value, this.fetchFn);
    if (check === "invalid") return check;
    const now = new Date();
    const row = {
      ...seal(key, value, `${userId}:${kind}`),
      last4: value.slice(-4),
      lastCheck: check,
      lastCheckAt: now,
      lastError: null,
      updatedAt: now,
    };
    await this.db
      .insert(userSecrets)
      .values({ userId, kind, ...row })
      .onConflictDoUpdate({
        target: [userSecrets.userId, userSecrets.kind],
        set: { ...row, lastUsedAt: null },
      });
    return check;
  }

  async check(userId: string, kind: SecretKind): Promise<KeyCheck | null> {
    const value = await this.reveal(userId, kind);
    if (!value) return null;
    const check = await checkKey(kind, value, this.fetchFn);
    await this.db
      .update(userSecrets)
      .set({ lastCheck: check, lastCheckAt: new Date(), ...(check === "ok" && { lastError: null }) })
      .where(this.row(userId, kind));
    return check;
  }

  async remove(userId: string, kind: SecretKind) {
    await this.db.delete(userSecrets).where(this.row(userId, kind));
  }

  /** The plain key, for server-side calls only. Never return it to a client. */
  async reveal(userId: string, kind: SecretKind): Promise<string | null> {
    if (!this.key) return null;
    const [r] = await this.db.select().from(userSecrets).where(this.row(userId, kind));
    if (!r) return null;
    try {
      return unseal(this.key, r, `${userId}:${kind}`);
    } catch {
      return null; // SECRETS_KEY changed: the user has to enter the key again.
    }
  }

  /** Records the outcome of an import's call, shown next to the key in settings. */
  async recordUse(userId: string, kind: SecretKind, error: string | null) {
    await this.db
      .update(userSecrets)
      .set({ lastUsedAt: new Date(), lastError: error })
      .where(this.row(userId, kind));
  }

  private row(userId: string, kind: SecretKind) {
    return and(eq(userSecrets.userId, userId), eq(userSecrets.kind, kind));
  }

  private requireKey() {
    if (!this.key) throw new DomainError("validation", "Key storage is not configured (SECRETS_KEY)");
    return this.key;
  }
}
