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
| `save_import_image(job_id, timestamp?)` | Stores the thumbnail, or the frame at `timestamp`, as a recipe image and returns `imageKey`. A chat agent can't pass a frame's bytes back to `upload_image`, so this does it server side. |

The tool text presents `start_import` as the user's own import service and the **first** step for any recipe link
the user shares, and says it does not get around sites that refuse it. The first wording ("use when … a site that blocks
you") read as a workaround: on claude.ai, after its own fetch of a BBC page was declined, the model refused to call
`start_import` on that page and rebuilt the recipe from a mirror site instead (21 Dec 2026).

Jobs are async because transcription and video description take longer than a chat client allows for a tool call.
The tool descriptions tell the agent to keep calling `get_import` until the job finishes.

**Result** (fields present when available):

- `source`: canonical URL, platform, title, creator (name + profile URL), duration, language.
- `page`: for web pages, the schema.org `Recipe` JSON-LD if the page has one, plus the main text as markdown.
- `caption`: the post caption or video description, verbatim. Creators often put the ingredient list there.
- `transcript`: language, text, and segments with start/end seconds.
- `visual`: Gemini's description of the video: on-screen text (with timestamps), the ingredients and amounts shown,
  and the actions in order. It describes what is shown and does not write a recipe.
- `thumbnail` (whether there is one, for `save_import_image`) and suggested `frameTimestamps`, evenly spaced, for
  `get_frames`.
- `notes`: what was skipped and why (e.g. "no Groq key: no transcript").

### Pipeline

1. **Classify** the URL (same detection as ADR 0009) and resolve short links.
2. **Web page:** plain fetch first. If the response has a `Recipe` JSON-LD or enough readable text, use it. Otherwise
   render it in headless Chromium (one tab, 20 s budget, no persistent profile, images/media/fonts not loaded) and
   extract again. A site that **refuses** the server (HTTP 401/403/429/451/503) is not retried in a browser and no
   fingerprint tricks are used: the job fails with `blocked`, and the agent asks the user to paste the text. The
   browser is only for pages that load but are empty until JavaScript runs.
3. **Video** (YouTube, Instagram, Facebook, TikTok, X): `yt-dlp -J` for metadata and caption; for Instagram, the embed
   page's caption if yt-dlp gives none. Download H.264 at up to 720 px on the short side (max 20 min, 200 MB) and the
   thumbnail. H.264 matters: platforms otherwise serve AV1 at full size (1440×2560 for a reel), which took 3× the CPU
   to decode for frames.
4. **Transcribe** (Groq key set): ffmpeg to Opus, 32 kbps mono (a 20-minute video is ~5 MB, well under Groq's 25 MB limit), then `whisper-large-v3-turbo` with
   segment timestamps and language detection.
5. **Describe** (Gemini key set): when the transcript is empty or very short (music-only clip), or the agent passed
   `visual: true` to `start_import`. YouTube goes in by URL; other videos are uploaded through the Files API and
   deleted after the call. The prompt asks for on-screen text, amounts and actions with timestamps. The model is the
   current stable Flash model, set by `GEMINI_MODEL`.
6. **Frames:** suggested timestamps are evenly spaced (3–12). Scene detection was measured at ~0.2× the video's length
   in CPU time on H.264 (0.5× on AV1), too much for the VPS; the transcript and Gemini's description give exact
   timestamps. `get_frames` cuts frames on demand from the kept video (~0.3–0.7 s CPU each).

No cookies and no proxy. Every download is anonymous. If a platform asks for a login or rate-limits the server, the job
fails with `login_required`, `source_rate_limited` or `blocked`. The agent tells the user, who can paste the caption or send the
video file instead. Failures are logged by platform so a block shows up early.

### Where it runs

- **`extractor` container**, a second Coolify service from `extractor/` in this repo: Python slim, yt-dlp (updated on
  every image build), ffmpeg, Playwright Chromium. It has a small internal HTTP API (`extractor/app.py`: start a job, poll it,
  fetch its audio/video/thumbnail, cut frames, delete), authenticated with `EXTRACTOR_TOKEN` and reachable only on the
  internal network. It has no database access and **never sees API keys**. It runs as non-root with a read-only root
  filesystem, is limited to 1 CPU and 1 GB RAM, and refuses URLs (and redirects, and browser requests) that resolve to
  private addresses. Downloaded files are untrusted data and are never executed.
- **The app** owns the queue. An in-process worker claims `queued` jobs (`FOR UPDATE SKIP LOCKED`), one at a time,
  sends the extractor the URL, then itself calls Groq and Gemini with that user's keys (fetching the audio or video
  from the extractor), and stores the result. Jobs left `running` after a
  restart are re-queued once, then failed.
- **Storage:** an `import_jobs` table (id, user, URL, canonical URL, status, stage, result `jsonb`, error code,
  timestamps). Video, audio and thumbnail stay on the extractor's own volume (`/data/jobs/<job_id>/`). An hourly sweep
  in the app and the extractor's own sweep delete jobs and files older than 7 days. Jobs are private to the user who started them.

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
- New env: `SECRETS_KEY`, `EXTRACTOR_URL`, `EXTRACTOR_TOKEN`, `GEMINI_MODEL` (default `gemini-flash-latest`). ADR 0012
  lists them.
- **Measured cost** (extractor capped at 1 CPU / 1 GB on a laptop, 20 Dec 2026; the VPS's ARM cores are slower):

  | Import | Wall | CPU | Peak memory | Downloaded |
  | --- | --- | --- | --- | --- |
  | Instagram reel, 34 s | 5.0 s | 2.1 s | 98 MB | 8.3 MB |
  | Facebook video, 26 s | 5.2 s | 1.9 s | 94 MB | 8.1 MB |
  | YouTube, 3.5 min | 8.3 s | 3.3 s | 144 MB | 29.5 MB |
  | Web page, plain fetch | 2–6 s | 0.5–1.3 s | 48–77 MB | 0.6–2.8 MB |
  | Web page rendered in Chromium | 12 s | 5.8 s | 339 MB | 2.6 MB |
  | 8 frames | 2 s | 2 s | | |

  The extractor idles at ~60–100 MB. The browser render is the heaviest step, and well inside the 1 GB limit.
