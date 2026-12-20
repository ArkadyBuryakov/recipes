import { beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { createUserWithPassword } from "../../server/bootstrap";
import { importJobs, userSecrets } from "../../server/db/schema";
import { DomainError } from "../../server/errors";
import { ImageService, MemoryImageStore } from "../../server/images";
import type { Extractor } from "../../server/imports/extractor";
import { ExtractorUnavailable } from "../../server/imports/extractor";
import { ImportService } from "../../server/imports/service";
import type { ExtractorResult, ExtractorStatus } from "../../server/imports/types";
import { SecretService } from "../../server/secrets";
import { db, resetDb } from "./db";

beforeEach(resetDb);

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const video = (over: Partial<ExtractorResult> = {}): ExtractorResult =>
  ({
    kind: "video",
    platform: "instagram",
    canonical_url: "https://www.instagram.com/reel/ABC123/?igsh=x",
    title: "Video by chef",
    uploader: "Chef",
    uploader_url: null,
    duration: 33.5,
    language: null,
    caption: "Chicken fritters: 500 g chicken, 1 egg",
    caption_source: "metadata",
    has_audio: true,
    has_video: true,
    video_bytes: 1000,
    thumbnail: true,
    frame_timestamps: [5, 15, 25],
    notes: [],
    ...over,
  }) as ExtractorResult;

/** In-memory extractor: finishes a job after one `running` poll. */
class FakeExtractor implements Extractor {
  results = new Map<string, ExtractorStatus>();
  polls = new Map<string, number>();
  started: { id: string; url: string; kind: string }[] = [];
  next: ExtractorStatus = { status: "done", stage: "done", result: video() };
  down = false;

  async start(id: string, input: { url: string; kind: "video" | "web" }) {
    if (this.down) throw new ExtractorUnavailable("down");
    this.started.push({ id, ...input });
    this.results.set(id, this.next);
  }
  async status(id: string): Promise<ExtractorStatus> {
    const n = (this.polls.get(id) ?? 0) + 1;
    this.polls.set(id, n);
    if (n === 1) return { status: "running", stage: "downloading" };
    return this.results.get(id) ?? { status: "missing" };
  }
  async file(_id: string, name: "audio" | "video" | "thumbnail") {
    if (name === "thumbnail") return new Response(PNG, { headers: { "content-type": "image/png" } });
    return new Response(new Uint8Array(1000), {
      headers: { "content-type": name === "audio" ? "audio/ogg" : "video/mp4", "content-length": "1000" },
    });
  }
  async frames(_id: string, timestamps: number[]) {
    return timestamps.map((t) => ({ t, base64: PNG.toString("base64") }));
  }
  async remove(id: string) {
    this.results.delete(id);
  }
}

/** Fake Groq and Gemini APIs; records every call. */
function providers(opts: { groq?: number; transcript?: string } = {}) {
  const calls: string[] = [];
  const fetchFn = (async (input: Request | string | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    calls.push(`${req.method} ${url.host}${url.pathname}`);
    if (url.pathname.endsWith("/models")) return new Response("{}");
    if (url.pathname.endsWith("/audio/transcriptions")) {
      if (opts.groq && opts.groq !== 200) return new Response("{}", { status: opts.groq });
      return Response.json({
        text:
          opts.transcript ?? "Today we make chicken fritters with five hundred grams of chicken and one egg",
        language: "en",
        segments: [{ start: 0.04, end: 3.21, text: " Today we make chicken fritters" }],
      });
    }
    if (url.pathname === "/upload/v1beta/files")
      return new Response("{}", { headers: { "x-goog-upload-url": "https://upload.test/session" } });
    if (url.host === "upload.test")
      return Response.json({
        file: { name: "files/f1", uri: "https://gemini.test/files/f1", state: "ACTIVE" },
      });
    if (url.pathname.endsWith(":generateContent"))
      return Response.json({ candidates: [{ content: { parts: [{ text: "00:03 text: 500 g chicken" }] } }] });
    if (req.method === "DELETE") return new Response("{}");
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fetchFn, calls };
}

async function setup(opts: Parameters<typeof providers>[0] = {}) {
  const user = await createUserWithPassword(db, {
    email: `u${randomBytes(4).toString("hex")}@test`,
    password: "password123",
    name: "U",
    role: "editor",
  });
  const p = providers(opts);
  const secrets = new SecretService(db, randomBytes(32), p.fetchFn);
  const extractor = new FakeExtractor();
  const images = new ImageService(db, new MemoryImageStore());
  const imports = new ImportService(db, secrets, images, extractor, { fetch: p.fetchFn, pollMs: 5 });
  return { userId: user.id as string, secrets, extractor, imports, calls: p.calls };
}

async function finish(imports: ImportService, userId: string, jobId: string) {
  while (await imports.runNext()) {}
  return imports.get(userId, jobId);
}

describe("user secrets", () => {
  test("stores encrypted, shows only the last 4, and removes", async () => {
    const { userId, secrets } = await setup();
    expect(await secrets.set(userId, "groq", "  gsk_abcdefghijklmnop1234 ")).toBe("ok");
    const [row] = await db.select().from(userSecrets);
    expect(row?.ciphertext).not.toContain("gsk_");
    const status = await secrets.status(userId);
    expect(status.groq?.last4).toBe("1234");
    expect(status.gemini).toBeNull();
    expect(await secrets.reveal(userId, "groq")).toBe("gsk_abcdefghijklmnop1234");
    await secrets.remove(userId, "groq");
    expect((await secrets.status(userId)).groq).toBeNull();
  });

  test("an invalid key is not stored, a malformed one is rejected", async () => {
    const { userId } = await setup();
    const rejecting = new SecretService(
      db,
      randomBytes(32),
      (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch,
    );
    expect(await rejecting.set(userId, "gemini", "AIzaSyInvalidInvalid0000")).toBe("invalid");
    expect((await rejecting.status(userId)).gemini).toBeNull();
    await expect(rejecting.set(userId, "gemini", "has spaces in it")).rejects.toBeInstanceOf(DomainError);
  });

  test("keys are per user and unreadable with another SECRETS_KEY", async () => {
    const a = await setup();
    const b = await setup();
    await a.secrets.set(a.userId, "groq", "gsk_userAuserAuserA0000");
    expect(await b.secrets.reveal(b.userId, "groq")).toBeNull();
    expect(await b.secrets.reveal(a.userId, "groq")).toBeNull(); // different key
  });
});

describe("imports", () => {
  test("video: caption, Groq transcript, normalised url, recorded key use", async () => {
    const { userId, secrets, imports, extractor, calls } = await setup();
    await secrets.set(userId, "groq", "gsk_abcdefghijklmnop1234");
    const started = await imports.start(userId, "https://www.instagram.com/reel/ABC123/?igsh=tracking");
    expect(started.status).toBe("queued");
    expect(started.url).toBe("https://www.instagram.com/reel/ABC123/");

    const done = await finish(imports, userId, started.jobId);
    expect(done.status).toBe("done");
    expect(extractor.started[0]).toMatchObject({
      kind: "video",
      url: "https://www.instagram.com/reel/ABC123/",
    });
    const r = done.result!;
    expect(r.source).toMatchObject({ url: "https://www.instagram.com/reel/ABC123/", platform: "instagram" });
    expect(r.source.creator?.name).toBe("Chef");
    expect(r.caption).toContain("500 g chicken");
    expect(r.transcript?.segments[0]).toEqual({ start: 0, end: 3.2, text: "Today we make chicken fritters" });
    expect(r.visual).toBeUndefined(); // speech present, no Gemini key and not asked for
    expect(calls.some((c) => c.includes("generateContent"))).toBe(false);
    expect((await secrets.status(userId)).groq?.lastUsedAt).not.toBeNull();
  });

  test("music-only video: Gemini describes it from the uploaded file, which is then deleted", async () => {
    const { userId, secrets, imports, calls } = await setup({ transcript: "" });
    await secrets.set(userId, "groq", "gsk_abcdefghijklmnop1234");
    await secrets.set(userId, "gemini", "AIzaSyValidValidValid000");
    const { jobId } = await imports.start(userId, "https://www.instagram.com/reel/ABC123/");
    const done = await finish(imports, userId, jobId);
    expect(done.result?.visual?.text).toContain("500 g chicken");
    expect(calls).toContain("POST upload.test/session");
    expect(calls).toContain("DELETE generativelanguage.googleapis.com/v1beta/files/f1");
  });

  test("YouTube goes to Gemini by URL, without an upload", async () => {
    const { userId, secrets, imports, extractor, calls } = await setup();
    await secrets.set(userId, "gemini", "AIzaSyValidValidValid000");
    extractor.next = {
      status: "done",
      stage: "done",
      result: video({ platform: "youtube", canonical_url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" }),
    };
    const { jobId } = await imports.start(userId, "https://youtu.be/dQw4w9WgXcQ", { visual: true });
    const done = await finish(imports, userId, jobId);
    expect(done.result?.visual).toBeDefined();
    expect(calls.some((c) => c.includes("upload"))).toBe(false);
    expect(done.result?.notes.join(" ")).toContain("no Groq API key");
  });

  test("provider problems become notes, not failures", async () => {
    const { userId, secrets, imports } = await setup({ groq: 429 });
    await secrets.set(userId, "groq", "gsk_abcdefghijklmnop1234");
    const { jobId } = await imports.start(userId, "https://www.instagram.com/reel/ABC123/");
    const done = await finish(imports, userId, jobId);
    expect(done.status).toBe("done");
    expect(done.result?.transcript).toBeUndefined();
    expect(done.result?.notes.join(" ")).toContain("Groq free-tier limit reached");
    expect((await secrets.status(userId)).groq?.lastError).toContain("limit");
  });

  test("web page result", async () => {
    const { userId, imports, extractor } = await setup();
    extractor.next = {
      status: "done",
      stage: "done",
      result: {
        kind: "web",
        canonical_url: "https://example.com/r/1",
        title: "Pancakes",
        site: "Example",
        recipe_jsonld: [{ "@type": "Recipe", name: "Pancakes" }],
        text: "Mix flour and milk",
        rendered: false,
        thumbnail: false,
        notes: [],
      },
    };
    const { jobId } = await imports.start(userId, "https://example.com/r/1?utm_source=x");
    const done = await finish(imports, userId, jobId);
    expect(extractor.started[0]?.kind).toBe("web");
    expect(done.result?.page?.recipeJsonLd).toHaveLength(1);
    expect(done.result?.source).toMatchObject({ kind: "web", site: "Example" });
  });

  test("extractor failures carry a message for the user", async () => {
    const { userId, imports, extractor } = await setup();
    extractor.next = {
      status: "failed",
      stage: "downloading",
      error: { code: "login_required", message: "yt-dlp: login required" },
    };
    const { jobId } = await imports.start(userId, "https://www.instagram.com/reel/ABC123/");
    const done = await finish(imports, userId, jobId);
    expect(done.status).toBe("failed");
    expect(done.error?.code).toBe("login_required");
    expect(done.error?.message).toContain("paste the caption");
  });

  test("an unreachable extractor re-queues the job, then fails it", async () => {
    const { userId, imports, extractor } = await setup();
    extractor.down = true;
    const { jobId } = await imports.start(userId, "https://www.instagram.com/reel/ABC123/");
    for (let i = 0; i < 3; i++) await imports.runNext();
    const [row] = await db.select().from(importJobs).where(eq(importJobs.id, jobId));
    expect(row?.status).toBe("failed");
    expect(row?.errorCode).toBe("extractor_unavailable");
  });

  test("dedupes the same link within a day, keeps jobs private, frames and images", async () => {
    const a = await setup();
    const b = await setup();
    const first = await a.imports.start(a.userId, "https://www.instagram.com/reel/ABC123/?igsh=1");
    const again = await a.imports.start(a.userId, "https://instagram.com/reel/ABC123/?igsh=2");
    expect(again.jobId).toBe(first.jobId);
    expect(
      (await a.imports.start(a.userId, "https://www.instagram.com/reel/ABC123/", { visual: true })).jobId,
    ).not.toBe(first.jobId);
    await expect(b.imports.get(b.userId, first.jobId)).rejects.toBeInstanceOf(DomainError);

    await finish(a.imports, a.userId, first.jobId);
    const frames = await a.imports.frames(a.userId, first.jobId, [5, 5, 99]);
    expect(frames.map((f) => f.t)).toEqual([5, 33.4]);
    const saved = await a.imports.saveImage(a.userId, first.jobId);
    expect(saved.imageKey).toMatch(/^img\/.+\.webp$/);
    await expect(a.imports.start(a.userId, "http://127.0.0.1/admin")).rejects.toBeInstanceOf(DomainError);
  });

  test("sweep deletes old jobs; recover re-queues interrupted ones", async () => {
    const { userId, imports } = await setup();
    const { jobId } = await imports.start(userId, "https://example.com/a");
    await db.update(importJobs).set({ status: "running", attempts: 1 }).where(eq(importJobs.id, jobId));
    await imports.recover();
    const [row] = await db.select().from(importJobs).where(eq(importJobs.id, jobId));
    expect(row?.status).toBe("queued");
    expect(await imports.sweep(new Date(Date.now() + 8 * 86400_000))).toBe(1);
  });
});
