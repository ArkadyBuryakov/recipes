/** Shapes shared by the import service, the extractor client and the job table (ADR 0016). */

export type Platform = "youtube" | "instagram" | "facebook" | "tiktok" | "x";

export type ImportErrorCode =
  | "invalid_url"
  | "login_required"
  | "blocked"
  | "source_rate_limited"
  | "unavailable"
  | "too_long"
  | "too_large"
  | "download_failed"
  | "fetch_failed"
  | "extractor_unavailable"
  | "interrupted"
  | "timeout";

export type TranscriptSegment = { start: number; end: number; text: string };

/** What the extractor container returns for a job (snake_case on the wire, see extractor/app.py). */
export type ExtractorVideo = {
  kind: "video";
  platform: Platform;
  canonical_url: string;
  title: string | null;
  uploader: string | null;
  uploader_url: string | null;
  duration: number | null;
  language: string | null;
  caption: string | null;
  caption_source: "metadata" | "embed" | null;
  has_audio: boolean;
  has_video: boolean;
  video_bytes: number | null;
  thumbnail: boolean;
  frame_timestamps: number[];
  notes: string[];
};

export type ExtractorWeb = {
  kind: "web";
  canonical_url: string;
  title: string | null;
  site: string | null;
  recipe_jsonld: unknown[];
  text: string | null;
  rendered: boolean;
  thumbnail: boolean;
  notes: string[];
};

export type ExtractorResult = ExtractorVideo | ExtractorWeb;

export type ExtractorStatus =
  | { status: "running"; stage: string | null }
  | { status: "done"; stage: string | null; result: ExtractorResult }
  | { status: "failed"; stage: string | null; error: { code: ImportErrorCode; message: string } }
  | { status: "missing" };

/** The finished job as the agent sees it (get_import). */
export type ImportResult = {
  source: {
    url: string;
    kind: "video" | "web";
    platform: Platform | null;
    title: string | null;
    creator: { name: string; url: string | null } | null;
    site: string | null;
    durationSeconds: number | null;
    language: string | null;
  };
  page?: { recipeJsonLd: unknown[]; text: string | null; rendered: boolean };
  caption?: string;
  transcript?: { language: string | null; text: string; segments: TranscriptSegment[] };
  visual?: { model: string; text: string };
  thumbnail: boolean;
  frameTimestamps: number[];
  notes: string[];
};
