import { and, desc, eq, gt, lt, ne, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { importJobs } from "../db/schema";
import { env } from "../env";
import { DomainError } from "../errors";
import type { ImageService } from "../images";
import { resolveShortLink } from "../recipes/short-links";
import type { SecretKind, SecretService } from "../secrets";
import { type Extractor, ExtractorUnavailable } from "./extractor";
import { GROQ_MODEL, geminiDescribe, groqTranscribe, ProviderError } from "./providers";
import type { ExtractorStatus, ImportErrorCode, ImportResult } from "./types";
import { classifyUrl, youtubeWatchUrl } from "./url";

/** Source import jobs (ADR 0016): the extractor fetches, Groq transcribes, Gemini describes, the agent writes. */

export const KEEP_DAYS = 7;
const DEDUPE_MS = 24 * 3600_000;
const EXTRACT_TIMEOUT_MS = 15 * 60_000;
const MAX_ATTEMPTS = 3;
/** Below this many spoken words the video probably shows the recipe instead of saying it. */
const FEW_WORDS = 15;
/** Larger videos are not uploaded to Gemini (YouTube goes by URL and has no limit here). */
const MAX_GEMINI_UPLOAD = 100 * 1024 * 1024;
export const MAX_FRAMES = 8;

const MESSAGES: Record<ImportErrorCode, string> = {
  invalid_url: "That is not a public http(s) link.",
  login_required:
    "The platform wants a login to show this post, so the server can't download it. Ask the user to paste the caption, or to save the video and send the file.",
  blocked:
    "The site refuses automated access, so the server can't read it. Ask the user to paste the recipe text (or a screenshot).",
  source_rate_limited:
    "The platform is rate-limiting the server right now. Try again later, or ask the user to paste the caption.",
  unavailable: "The post is private, deleted or not available in the server's region.",
  too_long: "The video is longer than 20 minutes, too long to import.",
  too_large: "The video file is too large to import.",
  download_failed: "The video could not be downloaded.",
  fetch_failed: "The page could not be fetched.",
  extractor_unavailable: "The import service is not running. Try again in a few minutes.",
  interrupted: "The import was interrupted by a server restart. Start it again.",
  timeout: "The import took too long and was stopped.",
};

class JobFailure extends Error {
  constructor(
    readonly code: ImportErrorCode,
    message = MESSAGES[code],
  ) {
    super(message);
  }
}

export type ImportView = {
  jobId: string;
  status: "queued" | "running" | "done" | "failed";
  stage: string | null;
  url: string;
  createdAt: string;
  result?: ImportResult;
  error?: { code: string; message: string };
};

type Job = typeof importJobs.$inferSelect;

export class ImportService {
  constructor(
    private readonly db: Db,
    private readonly secrets: SecretService,
    private readonly images: ImageService,
    private readonly extractor: Extractor | null,
    private readonly options: { fetch?: typeof fetch; pollMs?: number; settingsUrl?: string } = {},
  ) {}

  /** False when no extractor is configured (EXTRACTOR_URL / EXTRACTOR_TOKEN). */
  get available() {
    return this.extractor !== null;
  }

  private get fetchFn() {
    return this.options.fetch ?? fetch;
  }

  private get settingsUrl() {
    return this.options.settingsUrl ?? `${env.PUBLIC_URL}/en/tokens`;
  }

  async start(userId: string, rawUrl: string, opts: { visual?: boolean } = {}): Promise<ImportView> {
    if (!this.extractor) throw new DomainError("validation", MESSAGES.extractor_unavailable);
    const target = classifyUrl(rawUrl);
    if (!target) throw new DomainError("validation", MESSAGES.invalid_url);
    const resolved = classifyUrl(await resolveShortLink(target.url, this.fetchFn)) ?? target;
    const visual = opts.visual ?? false;

    const [recent] = await this.db
      .select()
      .from(importJobs)
      .where(
        and(
          eq(importJobs.userId, userId),
          eq(importJobs.canonicalUrl, resolved.url),
          ne(importJobs.status, "failed"),
          gt(importJobs.createdAt, new Date(Date.now() - DEDUPE_MS)),
          ...(visual ? [eq(importJobs.visual, true)] : []),
        ),
      )
      .orderBy(desc(importJobs.createdAt))
      .limit(1);
    if (recent) return view(recent);

    const [job] = await this.db
      .insert(importJobs)
      .values({
        userId,
        url: rawUrl.trim(),
        canonicalUrl: resolved.url,
        platform: resolved.platform,
        visual,
        stage: "queued",
      })
      .returning();
    if (!job) throw new Error("insert failed");
    return view(job);
  }

  /** Waits up to `waitSeconds` for the job to finish. */
  async get(userId: string, jobId: string, waitSeconds = 0): Promise<ImportView> {
    const deadline = Date.now() + Math.min(waitSeconds, 45) * 1000;
    for (;;) {
      const job = await this.own(userId, jobId);
      if (job.status === "done" || job.status === "failed" || Date.now() >= deadline) return view(job);
      await Bun.sleep(Math.min(this.options.pollMs ?? 1000, Math.max(0, deadline - Date.now())));
    }
  }

  async frames(userId: string, jobId: string, timestamps: number[]) {
    const { extractor, job } = await this.finishedVideo(userId, jobId);
    const duration = job.result?.source.durationSeconds ?? Number.POSITIVE_INFINITY;
    const ts = [
      ...new Set(timestamps.map((t) => Math.round(Math.max(0, Math.min(t, duration - 0.1)) * 10) / 10)),
    ];
    if (!ts.length) throw new DomainError("validation", "Pass at least one timestamp");
    if (ts.length > MAX_FRAMES) throw new DomainError("validation", `At most ${MAX_FRAMES} frames per call`);
    const frames = await this.extractorCall(() => extractor.frames(job.id, ts));
    if (!frames.length)
      throw new DomainError("not_found", "The video for this import has expired; start it again");
    return frames;
  }

  /** Stores the thumbnail (or the frame at `timestamp`) as a recipe image. */
  async saveImage(userId: string, jobId: string, timestamp?: number) {
    const job = await this.own(userId, jobId);
    if (job.status !== "done" || !this.extractor)
      throw new DomainError("validation", "The import is not finished");
    const extractor = this.extractor;
    let bytes: Uint8Array | null = null;
    if (timestamp === undefined) {
      const res = await this.extractorCall(() => extractor.file(job.id, "thumbnail"));
      if (res) bytes = new Uint8Array(await res.arrayBuffer());
    } else {
      const [frame] = await this.frames(userId, jobId, [timestamp]);
      if (frame) bytes = Buffer.from(frame.base64, "base64");
    }
    if (!bytes) throw new DomainError("not_found", "This import has no thumbnail");
    return this.images.upload(bytes, userId);
  }

  /** Claims the oldest queued job and processes it. Returns false when the queue is empty. */
  async runNext(): Promise<boolean> {
    if (!this.extractor) return false;
    const [job] = await this.db
      .update(importJobs)
      .set({
        status: "running",
        stage: "starting",
        startedAt: new Date(),
        attempts: sql`${importJobs.attempts} + 1`,
      })
      .where(
        eq(
          importJobs.id,
          sql`(select ${importJobs.id} from ${importJobs} where ${importJobs.status} = 'queued' order by ${importJobs.createdAt} limit 1 for update skip locked)`,
        ),
      )
      .returning();
    if (!job) return false;
    try {
      const result = await this.process(job, this.extractor);
      await this.db
        .update(importJobs)
        .set({ status: "done", stage: "done", result, finishedAt: new Date() })
        .where(eq(importJobs.id, job.id));
    } catch (e) {
      if (e instanceof ExtractorUnavailable && job.attempts < MAX_ATTEMPTS) {
        console.error("import: extractor unavailable, will retry", e.message);
        await this.db
          .update(importJobs)
          .set({ status: "queued", stage: "waiting for the import service" })
          .where(eq(importJobs.id, job.id));
        return false;
      }
      const failure =
        e instanceof JobFailure
          ? e
          : e instanceof ExtractorUnavailable
            ? new JobFailure("extractor_unavailable")
            : new JobFailure(job.platform ? "download_failed" : "fetch_failed");
      if (!(e instanceof JobFailure || e instanceof ExtractorUnavailable))
        console.error("import failed", job.id, e);
      await this.db
        .update(importJobs)
        .set({
          status: "failed",
          stage: null,
          errorCode: failure.code,
          errorMessage: failure.message,
          finishedAt: new Date(),
        })
        .where(eq(importJobs.id, job.id));
    }
    return true;
  }

  /** After a restart: jobs left running are re-queued once, then failed. */
  async recover() {
    await this.db
      .update(importJobs)
      .set({ status: "failed", stage: null, errorCode: "interrupted", errorMessage: MESSAGES.interrupted })
      .where(and(eq(importJobs.status, "running"), sql`${importJobs.attempts} >= 2`));
    await this.db
      .update(importJobs)
      .set({ status: "queued", stage: "queued" })
      .where(eq(importJobs.status, "running"));
  }

  /** Deletes jobs (and the extractor's files) older than KEEP_DAYS. */
  async sweep(now = new Date()) {
    const old = await this.db
      .delete(importJobs)
      .where(lt(importJobs.createdAt, new Date(now.getTime() - KEEP_DAYS * 86400_000)))
      .returning({ id: importJobs.id });
    for (const { id } of old) await this.extractor?.remove(id).catch(() => {});
    return old.length;
  }

  /** Background worker: one job at a time. */
  run(intervalMs = 2000) {
    if (!this.extractor) return () => {};
    let busy = false;
    const tick = async () => {
      if (busy) return;
      busy = true;
      try {
        while (await this.runNext()) {}
      } catch (e) {
        console.error("import worker", e);
      } finally {
        busy = false;
      }
    };
    void this.recover().catch((e) => console.error("import recover", e));
    const worker = setInterval(tick, intervalMs);
    const sweeper = setInterval(
      () => void this.sweep().catch((e) => console.error("import sweep", e)),
      3600_000,
    );
    return () => {
      clearInterval(worker);
      clearInterval(sweeper);
    };
  }

  private async process(job: Job, ex: Extractor): Promise<ImportResult> {
    const kind = job.platform ? "video" : "web";
    await this.setStage(job.id, kind === "video" ? "downloading" : "fetching the page");
    await ex.start(job.id, { url: job.canonicalUrl, kind });

    const deadline = Date.now() + EXTRACT_TIMEOUT_MS;
    let status: ExtractorStatus;
    let stage: string | null = null;
    for (;;) {
      status = await ex.status(job.id);
      if (status.status !== "running") break;
      if (Date.now() > deadline) throw new JobFailure("timeout");
      if (status.stage && status.stage !== stage) {
        stage = status.stage;
        await this.setStage(job.id, stage);
      }
      await Bun.sleep(this.options.pollMs ?? 2000);
    }
    if (status.status === "missing") throw new JobFailure("interrupted");
    if (status.status === "failed")
      throw new JobFailure(status.error.code in MESSAGES ? status.error.code : "download_failed");

    const x = status.result;
    const notes = [...x.notes];
    if (x.kind === "web")
      return {
        source: {
          url: classifyUrl(x.canonical_url)?.url ?? job.canonicalUrl,
          kind: "web",
          platform: null,
          title: x.title,
          creator: null,
          site: x.site,
          durationSeconds: null,
          language: null,
        },
        page: { recipeJsonLd: x.recipe_jsonld, text: x.text, rendered: x.rendered },
        thumbnail: x.thumbnail,
        frameTimestamps: [],
        notes,
      };

    const result: ImportResult = {
      source: {
        url: classifyUrl(x.canonical_url)?.url ?? job.canonicalUrl,
        kind: "video",
        platform: x.platform,
        title: x.title,
        creator: x.uploader ? { name: x.uploader, url: x.uploader_url } : null,
        site: null,
        durationSeconds: x.duration,
        language: x.language,
      },
      ...(x.caption && { caption: x.caption }),
      thumbnail: x.thumbnail,
      frameTimestamps: x.frame_timestamps,
      notes,
    };

    if (!x.has_audio) notes.push("The video has no audio track.");
    else
      await this.withKey(job, "groq", notes, "No transcript", async (key) => {
        await this.setStage(job.id, "transcribing");
        const audio = await ex.file(job.id, "audio");
        if (!audio) {
          notes.push("No transcript: the audio could not be extracted.");
          return;
        }
        const t = await groqTranscribe(key, await audio.blob(), this.fetchFn);
        result.transcript = t;
        if (t.language && !result.source.language) result.source.language = t.language;
        notes.push(`Transcribed with Groq ${GROQ_MODEL}.`);
      });

    const words = result.transcript?.text.split(/\s+/).filter(Boolean).length ?? 0;
    const wantVisual = x.has_video && (job.visual || words < FEW_WORDS);
    if (wantVisual)
      await this.withKey(job, "gemini", notes, "No description of the video", async (key) => {
        const youtubeUrl = youtubeWatchUrl(result.source.url, x.platform);
        if (!youtubeUrl && (x.video_bytes ?? 0) > MAX_GEMINI_UPLOAD) {
          notes.push("No description of the video: the file is too large to send to Gemini.");
          return;
        }
        await this.setStage(job.id, "describing the video");
        let input: Parameters<typeof geminiDescribe>[1];
        if (youtubeUrl) input = { youtubeUrl };
        else {
          const file = await ex.file(job.id, "video");
          const bytes = Number(file?.headers.get("content-length") ?? x.video_bytes ?? 0);
          if (!file || !bytes) {
            notes.push("No description of the video: the video file is missing.");
            return;
          }
          input = { file, bytes, mimeType: file.headers.get("content-type") ?? "video/mp4" };
        }
        result.visual = { model: env.GEMINI_MODEL, text: await geminiDescribe(key, input, this.fetchFn) };
      });
    return result;
  }

  /** Runs a provider call with the job owner's key; problems become notes, never a failed import. */
  private async withKey(
    job: Job,
    kind: SecretKind,
    notes: string[],
    what: string,
    fn: (key: string) => Promise<void>,
  ) {
    const name = kind === "groq" ? "Groq" : "Gemini";
    const key = await this.secrets.reveal(job.userId, kind);
    if (!key) {
      notes.push(`${what}: the user has no ${name} API key. They can add one at ${this.settingsUrl}`);
      return;
    }
    try {
      await fn(key);
      await this.secrets.recordUse(job.userId, kind, null);
    } catch (e) {
      const message =
        e instanceof ProviderError
          ? e.code === "invalid_key"
            ? `${name} rejected the API key; the user should replace it at ${this.settingsUrl}`
            : e.code === "rate_limited"
              ? `${name} free-tier limit reached; try again later`
              : e.message
          : `${name} call failed`;
      if (!(e instanceof ProviderError)) console.error(`import ${kind}`, job.id, e);
      notes.push(`${what}: ${message}.`);
      await this.secrets.recordUse(job.userId, kind, message);
    }
  }

  private async own(userId: string, jobId: string): Promise<Job> {
    if (!/^[0-9a-f-]{36}$/i.test(jobId)) throw new DomainError("not_found", "No such import");
    const [job] = await this.db
      .select()
      .from(importJobs)
      .where(and(eq(importJobs.id, jobId), eq(importJobs.userId, userId)));
    if (!job) throw new DomainError("not_found", "No such import");
    return job;
  }

  private async finishedVideo(userId: string, jobId: string) {
    const job = await this.own(userId, jobId);
    if (job.status !== "done") throw new DomainError("validation", "The import is not finished");
    if (job.result?.source.kind !== "video")
      throw new DomainError("validation", "Frames exist only for videos");
    if (!this.extractor) throw new DomainError("validation", MESSAGES.extractor_unavailable);
    return { extractor: this.extractor, job };
  }

  private async extractorCall<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof ExtractorUnavailable)
        throw new DomainError("validation", MESSAGES.extractor_unavailable);
      throw e;
    }
  }

  private async setStage(id: string, stage: string) {
    await this.db.update(importJobs).set({ stage }).where(eq(importJobs.id, id));
  }
}

function view(job: Job): ImportView {
  return {
    jobId: job.id,
    status: job.status,
    stage: job.stage,
    url: job.canonicalUrl,
    createdAt: job.createdAt.toISOString(),
    ...(job.status === "done" && job.result && { result: job.result }),
    ...(job.status === "failed" && {
      error: { code: job.errorCode ?? "failed", message: job.errorMessage ?? "Import failed" },
    }),
  };
}
