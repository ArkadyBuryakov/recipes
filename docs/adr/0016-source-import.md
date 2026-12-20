# 0016. Source import: fetch, transcribe, describe

**Status:** Accepted

## Context

Agents that create recipes over MCP (claude.ai on the phone, mostly) often can't read the source:

- the site blocks their web tools;
- the page is an SPA and a plain fetch returns only the initial script;
- the recipe exists only in a video (spoken, or shown on screen), and a chat agent can't download or watch it.

The workaround was a sandbox Claude Code project on the laptop (yt-dlp, ffmpeg, Phonon-2/Whisper, frame OCR). It needs the
laptop to be on and the link carried over by hand. The goal is the same capability from a single phone chat, at no cost
beyond free API tiers.

What was checked (20 Dec 2026):

- **Anonymous downloads work from the VPS.** yt-dlp 2026.12.12 in a throwaway container on the Hetzner host
  (`91.98.20.87`) resolved an Instagram reel, a Facebook share link and a YouTube video with no cookies, and fetched the
  first 64 KB of each media stream (HTTP 206). The Instagram embed page (`/embed/captioned/`) returned the caption as
  well. The two sandbox sessions had never used `--cookies-from-browser` either. TikTok was not tested.
- **Local models don't fit.** The VPS is a CAX11 (2 ARM cores, 3.7 GB RAM shared with Postgres, Coolify and other apps).
  Phonon-2 ships aarch64 builds, but it is English only, needs Whisper next to it for language detection and gap-fill,
  and pulls ~1.4 GB of dependencies.
- **Groq** (speech-to-text): base limits for `whisper-large-v3-turbo` are 10 requests/min, 100/day, 1,800 audio
  seconds/hour, 7,200/day; uploads up to 25 MB on the free tier; 10 s minimum billed length. Inference data is not
  retained by default, and Zero Data Retention can be switched on by any account.
- **Gemini** (video understanding): accepts public YouTube URLs directly (8 h of YouTube video/day on the free tier) and
  uploaded files. On the free tier Google may use inputs and outputs to improve its products, and human reviewers may
  read them; in the EEA, Switzerland and the UK the paid-service data terms apply to free quota too.

## Decision

### Scope

The server **fetches and perceives**; the agent still **structures**. Import tools return the raw material (page text,
caption, transcript, a description of what the video shows, frames). The calling agent writes the recipe with the
existing tools (`get_recipe_schema`, `create_recipe`, `upload_image`). No second agent runs on the server, and no Claude
token is stored.

This revises two earlier decisions:

- ADR 0007 dropped `import_from_url` ("the agent fetches and structures pages itself"). Fetching moves to the server;
  structuring stays with the agent.
- Round-2 E1/I4: "we don't authenticate to 3rd party services for LLM". The server now calls Groq and Gemini, but only
  with **each user's own key**, configured in their settings. The site has no API account of its own, and without a key
  the related step is skipped, not failed.

### MCP tools (`/mcp/editor` only)

| Tool | Returns |
| --- | --- |
| `start_import(url, visual?)` | `{ job_id }`. Queues a job and returns immediately. If the same user imported the same canonical URL in the last 24 h, returns that job. |
| `get_import(job_id, wait_seconds?)` | Waits up to `wait_seconds` (max 45, default 30) for the job to finish, then returns `status` (`queued` \| `running` \| `done` \| `failed`), `stage`, and on `done` the result below. On `failed`, an error `code` and a message written for the user. |
| `get_frames(job_id, timestamps)` | Up to 8 JPEG frames (720 px on the long side) as MCP image content, at the given seconds. Lets the agent read on-screen text itself. |

Jobs are async because transcription and video description take longer than a chat client allows for a tool call.
The tool descriptions tell the agent to keep calling `get_import` until the job finishes.

**Result** (fields present when available):

- `source`: canonical URL, platform, title, creator (name + profile URL), duration, language.
- `page`: for web pages, the schema.org `Recipe` JSON-LD if the page has one, plus the main text as markdown.
- `caption`: the post caption or video description, verbatim. Creators often put the ingredient list there.
- `transcript`: language, text, and segments with start/end seconds.
- `visual`: Gemini's description of the video: on-screen text (with timestamps), the ingredients and amounts shown,
  and the actions in order. It describes what is shown and does not write a recipe.
- `thumbnail_url` and suggested `frame_timestamps` (scene changes), for `get_frames` and `upload_image`.
- `notes`: what was skipped and why (e.g. "no Groq key: no transcript").

### Pipeline

1. **Classify** the URL (same detection as ADR 0009) and resolve short links.
2. **Web page:** plain fetch first. If the response has a `Recipe` JSON-LD or enough readable text, use it. Otherwise
   render it in headless Chromium (one tab, 20 s budget, no persistent profile) and extract again.
3. **Video** (YouTube, Instagram, Facebook, TikTok, X): `yt-dlp -J` for metadata and caption; for Instagram, the embed
   page's caption if yt-dlp gives none. Download the smallest stream that has audio (max 20 min, 200 MB) and the
   thumbnail.
4. **Transcribe** (Groq key set): ffmpeg to Opus, 32 kbps mono (~2 h fits in 25 MB), then `whisper-large-v3-turbo` with
   segment timestamps and language detection.
5. **Describe** (Gemini key set): when the transcript is empty or very short (music-only clip), or the agent passed
   `visual: true` to `start_import`. YouTube goes in by URL; other videos are uploaded through the Files API and
   deleted after the call. The prompt asks for on-screen text, amounts and actions with timestamps. The model is the
   current stable Flash model, set by `GEMINI_MODEL`.
6. **Frames:** ffmpeg scene detection for suggested timestamps; `get_frames` extracts on demand from the kept video.

No cookies and no proxy. Every download is anonymous. If a platform asks for a login or rate-limits the server, the job
fails with `login_required` or `source_rate_limited`. The agent tells the user, who can paste the caption or send the
video file instead. Failures are logged by platform so a block shows up early.

### Where it runs

- **`extractor` container**, a second Coolify service from `extractor/` in this repo: Python slim, yt-dlp (updated on
  every image build), ffmpeg, Playwright Chromium. It has a small internal HTTP API (`POST /run`), is reachable only on
  the internal network, has no database access and no stored secrets, runs as non-root with a read-only root
  filesystem, and is limited to 1 CPU and 1 GB RAM. Each job works in its own tmpfs directory. Downloaded files are
  untrusted data and are never executed.
- **The app** owns the queue. An in-process worker claims `queued` jobs (`FOR UPDATE SKIP LOCKED`), one at a time,
  sends the extractor the URL and that user's keys for this job only, and stores the result. Jobs left `running` after a
  restart are re-queued once, then failed.
- **Storage:** an `import_jobs` table (id, user, URL, canonical URL, status, stage, result `jsonb`, error code,
  timestamps). Video, frames and thumbnail live under `imports/<job_id>/` in the images bucket, and a daily sweep
  deletes jobs and files older than 7 days. Jobs are private to the user who started them.

### Credentials: per-user keys in settings

- A **"Services for import"** section on `/:lang/tokens`, the editor's personal page for agent setup. Two fields:
  **Groq API key** and **Gemini API key**. Each is optional.
- Keys are **write-only**. After saving, the page shows "set · ends in `…a1b2` · updated <date>" with **Check**,
  **Replace** and **Remove**. The full key is never shown again, never returned by MCP, and never logged; the extractor
  logs redact it.
- **Check** makes a free call (list models) and shows OK, invalid, or rate-limited. Saving also runs it.
- Stored in a `user_secrets` table (user, kind, ciphertext, IV, last 4 characters, timestamps, last used, last error),
  encrypted with AES-256-GCM. The key comes from a new `SECRETS_KEY` env var (32 random bytes, base64), and the user id
  plus kind is the additional authenticated data, so a row can't be moved to another user.
- MCP calls resolve the user from the OAuth token or API token, and jobs use only that user's keys. Without a Groq key
  there is no transcript, and without a Gemini key no `visual`; `notes` says which and links to the settings page.
- Each field has an expandable `<details>` block with the steps below, in both languages.

<details>
<summary><strong>How to get a Groq API key</strong> (speech-to-text)</summary>

1. Open [console.groq.com](https://console.groq.com) and sign in (Google, GitHub or email). The free plan needs no card.
2. Open **Settings → Data Controls** ([console.groq.com/settings/data-controls](https://console.groq.com/settings/data-controls))
   and turn on **Zero Data Retention**. Imports don't use batch jobs or fine-tuning, so nothing breaks.
3. Open **API Keys** ([console.groq.com/keys](https://console.groq.com/keys)) and click **Create API Key**. Name it
   `recipes`.
4. Copy the key right away (it starts with `gsk_`). Groq shows it only once.
5. Paste it here and click **Save**. The page checks it.

Free limits are roughly 100 transcriptions and 2 hours of audio a day; your exact numbers are under **Settings →
Limits** in the Groq console. Remove the key there to revoke it.
</details>

<details>
<summary><strong>How to get a Gemini API key</strong> (videos without speech)</summary>

1. Open [aistudio.google.com/apikey](https://aistudio.google.com/apikey) and sign in with a Google account (18+).
   Accept the terms. A default Google Cloud project is created for you.
2. Click **Create API key**. If asked, restrict it to the Gemini API.
3. Copy the key, paste it here and click **Save**. The page checks it.
4. Don't add a billing account unless you want the paid tier. The free tier is enough for occasional imports.

On the free tier Google may use what's sent to improve its products, and reviewers may read it. Imports send only
public videos and no personal data. The free tier allows up to 8 hours of YouTube video a day; your rate limits are
shown in AI Studio. Delete the key in AI Studio to revoke it.
</details>

### Later (not part of this decision)

- **Share target:** the PWA accepts a shared video file or link (Web Share Target), so a saved video can be imported
  when the platform blocks the server.
- Push notification when a job finishes (VAPID is already set up, ADR 0010).

## Consequences

- One phone chat can go from a link to a recipe, with the laptop off.
- The VPS runs a second container. Video downloads and Chromium are bounded by the 1 CPU / 1 GB limit, so the recipes
  app keeps its headroom, but imports queue up behind each other.
- Anonymous downloads can stop working at any time (IP reputation, platform changes). The fallback is the user pasting
  the caption or, later, sharing the file. yt-dlp must be kept current; rebuilding the extractor image updates it.
- Imports depend on two free tiers whose limits and terms can change. Each key belongs to its user, so limits are per
  person and the site pays nothing.
- The Gemini terms say only paid services may be used when "making API Clients available to users" in the EEA,
  Switzerland or the UK. Here each user calls Gemini with their own key for their own imports. Whether that counts is
  untested; if it does, Gemini needs a billing account (low cost at this volume) or is turned off for those users.
- `SECRETS_KEY` must be backed up next to the database dump: without it the stored keys can't be decrypted, and users
  have to enter them again (nothing else is lost).
- New env: `SECRETS_KEY`, `EXTRACTOR_URL`, `GEMINI_MODEL`. ADR 0012 lists them.
