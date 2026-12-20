import { env } from "../env";
import type { ExtractorStatus } from "./types";

/** The sandboxed extractor container (ADR 0016, extractor/app.py). It never sees API keys. */
export interface Extractor {
  start(jobId: string, input: { url: string; kind: "video" | "web" }): Promise<void>;
  status(jobId: string): Promise<ExtractorStatus>;
  /** audio.ogg, video.mp4 or the thumbnail; null when the job has none. */
  file(jobId: string, name: "audio" | "video" | "thumbnail"): Promise<Response | null>;
  frames(jobId: string, timestamps: number[]): Promise<{ t: number; base64: string }[]>;
  remove(jobId: string): Promise<void>;
}

export class ExtractorUnavailable extends Error {}

export class HttpExtractor implements Extractor {
  constructor(
    private readonly base: string,
    private readonly token: string,
  ) {}

  private async call(path: string, init: RequestInit = {}, timeoutMs = 30_000) {
    let res: Response;
    try {
      res = await fetch(`${this.base}${path}`, {
        ...init,
        headers: {
          Authorization: `Bearer ${this.token}`,
          "Content-Type": "application/json",
          ...init.headers,
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new ExtractorUnavailable(`Extractor unreachable: ${(e as Error).message}`);
    }
    if (res.status >= 500 || res.status === 401)
      throw new ExtractorUnavailable(
        `Extractor returned HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`,
      );
    return res;
  }

  async start(jobId: string, input: { url: string; kind: "video" | "web" }) {
    const res = await this.call(`/jobs/${jobId}`, { method: "POST", body: JSON.stringify(input) });
    await res.body?.cancel();
  }

  async status(jobId: string): Promise<ExtractorStatus> {
    const res = await this.call(`/jobs/${jobId}`);
    if (res.status === 404) return { status: "missing" };
    return (await res.json()) as ExtractorStatus;
  }

  async file(jobId: string, name: "audio" | "video" | "thumbnail") {
    const res = await this.call(`/jobs/${jobId}/${name}`, {}, 300_000);
    if (res.status === 404) return null;
    return res;
  }

  async frames(jobId: string, timestamps: number[]) {
    const res = await this.call(`/jobs/${jobId}/frames`, {
      method: "POST",
      body: JSON.stringify({ timestamps }),
    });
    if (res.status === 404) return [];
    return ((await res.json()) as { frames: { t: number; base64: string }[] }).frames;
  }

  async remove(jobId: string) {
    const res = await this.call(`/jobs/${jobId}`, { method: "DELETE" });
    await res.body?.cancel();
  }
}

export function createExtractor(): Extractor | null {
  return env.EXTRACTOR_URL && env.EXTRACTOR_TOKEN
    ? new HttpExtractor(env.EXTRACTOR_URL, env.EXTRACTOR_TOKEN)
    : null;
}
