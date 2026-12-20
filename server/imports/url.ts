import { publicHttpUrl } from "../net";
import type { Platform } from "./types";

const PLATFORMS: [RegExp, Platform][] = [
  [/(^|\.)(youtube\.com|youtu\.be)$/, "youtube"],
  [/(^|\.)instagram\.com$/, "instagram"],
  [/(^|\.)(facebook\.com|fb\.watch|fb\.com)$/, "facebook"],
  [/(^|\.)tiktok\.com$/, "tiktok"],
  [/(^|\.)(x\.com|twitter\.com)$/, "x"],
];

const TRACKING = /^(utm_\w+|fbclid|gclid|yclid|mc_\w+|igsh|igshid|si|evlk|share_id|ref|ref_src|s|t)$/i;

/**
 * Validates and normalises an import URL: public http(s) only, tracking params dropped. Video platforms keep only
 * what identifies the video (`v` for YouTube and Facebook watch links), so the same post shared twice is one import.
 */
export function classifyUrl(raw: string): { url: string; platform: Platform | null } | null {
  const url = publicHttpUrl(raw);
  if (!url) return null;
  url.hash = "";
  const host = url.hostname.toLowerCase().replace(/^(www|m|mobile|web)\./, "");
  const platform = PLATFORMS.find(([re]) => re.test(host))?.[1] ?? null;
  if (platform) {
    // instagram.com, m.facebook.com and www.youtube.com are the same post: use one hostname per site.
    if (!/^(youtu\.be|fb\.watch|v[mt]\.tiktok\.com)$/.test(host)) url.hostname = `www.${host}`;
    const v = url.searchParams.get("v");
    url.search = (platform === "youtube" || platform === "facebook") && v ? `?v=${v}` : "";
  } else {
    for (const key of [...url.searchParams.keys()]) if (TRACKING.test(key)) url.searchParams.delete(key);
  }
  return { url: url.toString(), platform };
}

/** A YouTube watch URL Gemini can take directly, or null. */
export function youtubeWatchUrl(url: string, platform: Platform | null): string | null {
  if (platform !== "youtube") return null;
  const u = new URL(url);
  const id = u.hostname.endsWith("youtu.be")
    ? u.pathname.slice(1)
    : (u.searchParams.get("v") ?? u.pathname.match(/\/(?:shorts|live|embed)\/([\w-]{11})/)?.[1]);
  return id && /^[\w-]{11}$/.test(id) ? `https://www.youtube.com/watch?v=${id}` : null;
}
