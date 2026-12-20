import { env } from "../env";
import type { TranscriptSegment } from "./types";

/** Calls to Groq (speech-to-text) and Gemini (video description) with the user's own key (ADR 0016). */

type Fetch = typeof fetch;

export type ProviderErrorCode = "invalid_key" | "rate_limited" | "failed";

export class ProviderError extends Error {
  constructor(
    readonly code: ProviderErrorCode,
    message: string,
  ) {
    super(message);
  }
}

async function fail(provider: string, res: Response): Promise<never> {
  const body = (await res.text().catch(() => "")).slice(0, 300);
  if (res.status === 429) throw new ProviderError("rate_limited", `${provider} rate limit reached`);
  if (res.status === 401 || res.status === 403 || /API_KEY_INVALID|invalid api key/i.test(body))
    throw new ProviderError("invalid_key", `${provider} rejected the API key`);
  throw new ProviderError("failed", `${provider} returned HTTP ${res.status}: ${body}`);
}

export const GROQ_MODEL = "whisper-large-v3-turbo";

export async function groqTranscribe(
  key: string,
  audio: Blob,
  fetchFn: Fetch = fetch,
): Promise<{ language: string | null; text: string; segments: TranscriptSegment[] }> {
  const form = new FormData();
  form.append("file", audio, "audio.ogg");
  form.append("model", GROQ_MODEL);
  form.append("response_format", "verbose_json");
  form.append("timestamp_granularities[]", "segment");
  const res = await fetchFn(`${env.GROQ_BASE_URL}/audio/transcriptions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}` },
    body: form,
    signal: AbortSignal.timeout(180_000),
  });
  if (!res.ok) return fail("Groq", res);
  const data = (await res.json()) as {
    text?: string;
    language?: string;
    segments?: { start: number; end: number; text: string }[];
  };
  return {
    language: data.language ?? null,
    text: (data.text ?? "").trim(),
    segments: (data.segments ?? []).map((s) => ({
      start: Math.round(s.start * 10) / 10,
      end: Math.round(s.end * 10) / 10,
      text: s.text.trim(),
    })),
  };
}

export const VISUAL_PROMPT = `This is a cooking video. Describe what it shows so that someone can write the recipe without watching it.
Do not write a recipe and do not guess; mark anything unclear with (?).
1. All on-screen text, verbatim, with timestamps (mm:ss).
2. Every ingredient that appears, with any amount shown or said, and when it appears.
3. The actions in order, with timestamps, including cooking times, temperatures and pan or oven settings that are shown or said.
4. Spoken sentences that state amounts, times or temperatures, quoted.
Write in the language of the video.`;

type VideoInput = { youtubeUrl: string } | { file: Response; bytes: number; mimeType: string };

/** Gemini describes the video: by URL for YouTube, otherwise uploaded to the Files API and deleted afterwards. */
export async function geminiDescribe(
  key: string,
  input: VideoInput,
  fetchFn: Fetch = fetch,
  model = env.GEMINI_MODEL,
): Promise<string> {
  const base = env.GEMINI_BASE_URL;
  const headers = { "x-goog-api-key": key };
  let fileName: string | null = null;
  let part: { file_data: { file_uri: string; mime_type?: string } };

  if ("youtubeUrl" in input) {
    part = { file_data: { file_uri: input.youtubeUrl } };
  } else {
    const start = await fetchFn(`${base}/upload/v1beta/files`, {
      method: "POST",
      headers: {
        ...headers,
        "Content-Type": "application/json",
        "X-Goog-Upload-Protocol": "resumable",
        "X-Goog-Upload-Command": "start",
        "X-Goog-Upload-Header-Content-Length": String(input.bytes),
        "X-Goog-Upload-Header-Content-Type": input.mimeType,
      },
      body: JSON.stringify({ file: { display_name: "recipe-import" } }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!start.ok) return fail("Gemini", start);
    const uploadUrl = start.headers.get("x-goog-upload-url");
    await start.body?.cancel();
    if (!uploadUrl) throw new ProviderError("failed", "Gemini gave no upload URL");
    const uploaded = await fetchFn(uploadUrl, {
      method: "POST",
      headers: {
        "Content-Length": String(input.bytes),
        "X-Goog-Upload-Offset": "0",
        "X-Goog-Upload-Command": "upload, finalize",
      },
      body: input.file.body,
      signal: AbortSignal.timeout(300_000),
    });
    if (!uploaded.ok) return fail("Gemini", uploaded);
    let file = ((await uploaded.json()) as { file: { name: string; uri: string; state?: string } }).file;
    fileName = file.name;
    for (let i = 0; file.state === "PROCESSING" && i < 60; i++) {
      await Bun.sleep(2000);
      const res = await fetchFn(`${base}/v1beta/${file.name}`, { headers });
      if (!res.ok) return fail("Gemini", res);
      file = (await res.json()) as typeof file;
    }
    if (file.state && file.state !== "ACTIVE")
      throw new ProviderError("failed", `Gemini could not process the video (${file.state})`);
    part = { file_data: { file_uri: file.uri, mime_type: input.mimeType } };
  }

  try {
    const res = await fetchFn(`${base}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ contents: [{ parts: [part, { text: VISUAL_PROMPT }] }] }),
      signal: AbortSignal.timeout(300_000),
    });
    if (!res.ok) return fail("Gemini", res);
    const data = (await res.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
    const text = (data.candidates?.[0]?.content?.parts ?? [])
      .map((p) => p.text ?? "")
      .join("")
      .trim();
    if (!text) throw new ProviderError("failed", "Gemini returned no description");
    return text;
  } finally {
    if (fileName)
      await fetchFn(`${base}/v1beta/${fileName}`, { method: "DELETE", headers }).then(
        (r) => r.body?.cancel(),
        () => {},
      );
  }
}
