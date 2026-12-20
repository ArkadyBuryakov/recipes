"""Source extractor for recipe imports (ADR 0016).

A small internal HTTP service, called only by the recipes app. It downloads videos (yt-dlp, anonymous) and web
pages (plain fetch, then headless Chromium), extracts audio and cuts frames. It never sees
API keys and never executes downloaded content. One job runs at a time; files are kept for KEEP_DAYS.

    POST   /jobs/<id>          {"url", "kind": "video" | "web"}  -> 202, runs in the background
    GET    /jobs/<id>          {"status": "running" | "done" | "failed", "stage", "result" | "error"}
    GET    /jobs/<id>/audio    audio.ogg (Opus, 32 kbps mono)
    GET    /jobs/<id>/video    video.mp4
    GET    /jobs/<id>/thumbnail
    POST   /jobs/<id>/frames   {"timestamps": [...]} -> {"frames": [{"t", "base64"}]}
    DELETE /jobs/<id>
    GET    /healthz
"""

import base64
import html
import ipaddress
import json
import os
import re
import shutil
import socket
import subprocess
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

DATA = Path(os.environ.get("DATA_DIR", "/data")) / "jobs"
TOKEN = os.environ.get("EXTRACTOR_TOKEN", "")
PORT = int(os.environ.get("PORT", "8080"))
MAX_DURATION = int(os.environ.get("MAX_DURATION_S", "1200"))
MAX_BYTES = int(os.environ.get("MAX_BYTES", str(200 * 1024 * 1024)))
KEEP_DAYS = 7
MAX_PAGE_BYTES = 5 * 1024 * 1024
UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
JOB_ID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
PLATFORM_HOSTS = [
    (re.compile(r"(^|\.)(youtube\.com|youtu\.be)$"), "youtube"),
    (re.compile(r"(^|\.)instagram\.com$"), "instagram"),
    (re.compile(r"(^|\.)(facebook\.com|fb\.watch|fb\.com)$"), "facebook"),
    (re.compile(r"(^|\.)tiktok\.com$"), "tiktok"),
    (re.compile(r"(^|\.)(x\.com|twitter\.com)$"), "x"),
]

run_lock = threading.Lock()


class Fail(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


# --- jobs on disk ---------------------------------------------------------------------------------------------


def job_dir(job_id: str) -> Path:
    return DATA / job_id


def write_status(job_id: str, **status):
    d = job_dir(job_id)
    d.mkdir(parents=True, exist_ok=True)
    tmp = d / "status.json.tmp"
    tmp.write_text(json.dumps(status))
    tmp.replace(d / "status.json")


def read_status(job_id: str):
    try:
        return json.loads((job_dir(job_id) / "status.json").read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return None


def sweep():
    if not DATA.exists():
        return
    cutoff = time.time() - KEEP_DAYS * 86400
    for d in DATA.iterdir():
        if d.is_dir() and d.stat().st_mtime < cutoff:
            shutil.rmtree(d, ignore_errors=True)


def recover():
    """Jobs that were running when the process stopped can't finish: mark them so the app stops waiting."""
    if not DATA.exists():
        return
    for d in DATA.iterdir():
        s = read_status(d.name)
        if s and s.get("status") == "running":
            write_status(d.name, status="failed", stage=None,
                         error={"code": "interrupted", "message": "The extractor restarted"})


# --- network guard --------------------------------------------------------------------------------------------

_public_cache: dict[str, bool] = {}


def is_public_host(host: str) -> bool:
    if host in _public_cache:
        return _public_cache[host]
    try:
        ips = {str(info[4][0]) for info in socket.getaddrinfo(host, None)}
        ok = bool(ips) and all(ipaddress.ip_address(ip.split("%")[0]).is_global for ip in ips)
    except (socket.gaierror, ValueError):
        ok = False
    _public_cache[host] = ok
    return ok


def check_public(url: str) -> str:
    u = urllib.parse.urlsplit(url)
    if u.scheme not in ("http", "https") or not u.hostname or u.username or u.password:
        raise Fail("invalid_url", "Not a public http(s) URL")
    if u.port not in (None, 80, 443) or not is_public_host(u.hostname):
        raise Fail("invalid_url", "The URL points to a private address")
    return url


class GuardedRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        check_public(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


_opener = urllib.request.build_opener(GuardedRedirects())


def http_get(url: str, limit: int = MAX_PAGE_BYTES, headers: dict | None = None):
    check_public(url)
    req = urllib.request.Request(url, headers={
        "User-Agent": UA,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.8,ru;q=0.6",
        **(headers or {}),
    })
    with _opener.open(req, timeout=20) as res:
        body = res.read(limit + 1)
        if len(body) > limit:
            raise Fail("too_large", "The page is too large")
        return res.geturl(), res.headers, body


def platform_of(url: str):
    host = (urllib.parse.urlsplit(url).hostname or "").lower()
    host = re.sub(r"^(www|m|mobile|web)\.", "", host)
    for pattern, name in PLATFORM_HOSTS:
        if pattern.search(host):
            return name
    return None


# --- web pages ------------------------------------------------------------------------------------------------

LD_JSON = re.compile(r"<script[^>]+type=[\"']application/ld\+json[\"'][^>]*>(.*?)</script>", re.S | re.I)


def find_recipes(node, out: list):
    if isinstance(node, list):
        for x in node:
            find_recipes(x, out)
    elif isinstance(node, dict):
        types = node.get("@type")
        types = types if isinstance(types, list) else [types]
        if "Recipe" in types:
            out.append(node)
        for key in ("@graph", "mainEntity", "itemListElement"):
            if key in node:
                find_recipes(node[key], out)


def recipe_jsonld(page: str) -> list:
    out: list = []
    for block in LD_JSON.findall(page):
        try:
            find_recipes(json.loads(block.strip()), out)
        except json.JSONDecodeError:
            continue
    return out[:3]


def meta(page: str, prop: str):
    m = re.search(rf"<meta[^>]+(?:property|name)=[\"']{re.escape(prop)}[\"'][^>]+content=[\"']([^\"']*)", page, re.I)
    if not m:
        m = re.search(rf"<meta[^>]+content=[\"']([^\"']*)[\"'][^>]+(?:property|name)=[\"']{re.escape(prop)}[\"']",
                      page, re.I)
    return html.unescape(m.group(1)).strip() if m else None


def page_text(page: str, url: str):
    import trafilatura

    return trafilatura.extract(page, url=url, output_format="markdown", include_tables=True, include_links=False,
                               include_comments=False, favor_recall=True)


def decode(body: bytes, headers) -> str:
    charset = headers.get_content_charset() if headers else None
    return body.decode(charset or "utf-8", errors="replace")


def render(url: str, set_stage):
    """Headless Chromium for pages that only render with JavaScript. Private hosts and heavy media are blocked."""
    from playwright.sync_api import sync_playwright

    set_stage("rendering the page")

    def route(r):
        host = urllib.parse.urlsplit(r.request.url).hostname or ""
        if r.request.resource_type in ("image", "media", "font") or not is_public_host(host):
            return r.abort()
        return r.continue_()

    with sync_playwright() as p:
        browser = p.chromium.launch()
        try:
            ctx = browser.new_context(user_agent=UA, locale="en-US", java_script_enabled=True)
            page = ctx.new_page()
            page.route("**/*", route)
            res = page.goto(url, wait_until="domcontentloaded", timeout=20_000)
            if res and res.status in (401, 403, 429, 451, 503):
                raise Fail("blocked", f"The site refuses automated access (HTTP {res.status})")
            try:
                page.wait_for_load_state("networkidle", timeout=8_000)
            except Exception:
                pass
            return page.url, page.content()
        finally:
            browser.close()


def run_web(job_id: str, url: str, set_stage):
    d = job_dir(job_id)
    notes: list[str] = []
    set_stage("fetching the page")
    rendered = False
    try:
        final_url, headers, body = http_get(url)
        page = decode(body, headers)
    except Fail:
        raise
    except urllib.error.HTTPError as e:
        # A refusal is respected: no retry in a browser. Rendering is only for pages that load but are empty (SPA).
        if e.code in (401, 403, 429, 451, 503):
            raise Fail("blocked", f"The site refuses automated access (HTTP {e.code})")
        if e.code in (404, 410):
            raise Fail("unavailable", "The page does not exist (HTTP 404)")
        else:
            raise Fail("fetch_failed", f"The site returned HTTP {e.code}")
    except Exception as e:
        raise Fail("fetch_failed", f"The page could not be fetched: {e}")

    recipes = recipe_jsonld(page)
    text = page_text(page, final_url) if page else None
    if not recipes and len(text or "") < 800:
        try:
            final_url, page = render(final_url, set_stage)
            check_public(final_url)
            rendered = True
            recipes = recipe_jsonld(page) or recipes
            text = page_text(page, final_url) or text
        except Fail:
            raise
        except Exception as e:
            notes.append(f"Rendering in a browser failed: {str(e).splitlines()[0][:200]}")
    if not recipes and not text:
        raise Fail("fetch_failed", "The page has no readable content")

    thumbnail = False
    image = meta(page, "og:image")
    if image:
        try:
            _, h, img = http_get(urllib.parse.urljoin(final_url, image), limit=10 * 1024 * 1024,
                                 headers={"Accept": "image/*"})
            if (h.get_content_type() or "").startswith("image/"):
                (d / "thumbnail").write_bytes(img)
                (d / "thumbnail.type").write_text(h.get_content_type())
                thumbnail = True
        except Exception:
            pass

    title = meta(page, "og:title")
    if not title:
        m = re.search(r"<title[^>]*>(.*?)</title>", page, re.S | re.I)
        title = html.unescape(m.group(1)).strip() if m else None
    return {
        "kind": "web",
        "canonical_url": final_url,
        "title": title,
        "site": meta(page, "og:site_name") or urllib.parse.urlsplit(final_url).hostname,
        "recipe_jsonld": recipes,
        "text": (text or "")[:60_000] or None,
        "rendered": rendered,
        "thumbnail": thumbnail,
        "notes": notes,
    }


# --- videos ---------------------------------------------------------------------------------------------------


def classify_ytdlp_error(message: str) -> Fail:
    m = message.lower()
    if any(s in m for s in ("login", "log in", "sign in", "cookies", "authentication", "not a bot")):
        return Fail("login_required", message)
    if any(s in m for s in ("rate-limit", "rate limit", "429", "too many requests")):
        return Fail("source_rate_limited", message)
    if any(s in m for s in ("private", "unavailable", "removed", "not found", "404", "does not exist", "deleted")):
        return Fail("unavailable", message)
    return Fail("download_failed", message)


def instagram_caption(url: str):
    m = re.search(r"/(?:p|reel|reels|tv)/([A-Za-z0-9_-]+)", url)
    if not m:
        return None
    try:
        _, headers, body = http_get(f"https://www.instagram.com/p/{m.group(1)}/embed/captioned/")
    except Exception:
        return None
    page = decode(body, headers)
    c = re.search(r'<div class="Caption">(.*?)</div>', page, re.S)
    if not c:
        return None
    text = re.sub(r"<br\s*/?>", "\n", c.group(1))
    text = re.sub(r'<a class="CaptionUsername"[^>]*>.*?</a>', "", text, flags=re.S)
    text = re.sub(r'<div class="CaptionComments">.*', "", text, flags=re.S)
    text = html.unescape(re.sub(r"<[^>]+>", "", text)).strip()
    return text or None


def ffmpeg(*args, timeout=600):
    return subprocess.run(["ffmpeg", "-hide_banner", "-nostdin", "-y", *args], capture_output=True, text=True,
                          timeout=timeout)


def has_stream(path: Path, kind: str) -> bool:
    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", kind, "-show_entries", "stream=index",
                        "-of", "csv=p=0", str(path)], capture_output=True, text=True, timeout=60)
    return bool(r.stdout.strip())


def probe_duration(video: Path):
    r = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(video)],
                       capture_output=True, text=True, timeout=60)
    try:
        return float(r.stdout.strip())
    except ValueError:
        return None


def suggested_times(duration: float | None) -> list[float]:
    """Evenly spaced frame suggestions. Scene detection was measured at ~0.2x the video length in CPU time on
    H.264 720p (3x that on AV1), too much for the VPS; the transcript and Gemini give exact timestamps instead."""
    if not duration:
        return []
    n = max(3, min(12, int(duration // 10)))
    return [round(duration * (i + 0.5) / n, 1) for i in range(n)]


def run_video(job_id: str, url: str, set_stage):
    import yt_dlp
    from yt_dlp.utils import DownloadError

    d = job_dir(job_id)
    notes: list[str] = []
    set_stage("reading the post")
    opts = {
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "socket_timeout": 20,
        "retries": 3,
        # H.264 decodes ~3x cheaper than AV1/VP9 on the CPU; res:720 caps the short side, so vertical videos too.
        "format": "bv*+ba/b",
        "format_sort": ["vcodec:h264", "res:720", "acodec:aac"],
        "merge_output_format": "mp4",
        "outtmpl": {"default": str(d / "video.%(ext)s")},
        "max_filesize": MAX_BYTES,
        "noprogress": True,
        "cachedir": False,
    }
    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=False)
            if info.get("_type") == "playlist":
                entries = [e for e in (info.get("entries") or []) if e]
                if not entries:
                    raise Fail("unavailable", "The post has no video")
                if len(entries) > 1:
                    notes.append(f"The post has {len(entries)} videos; only the first was imported.")
                caption = info.get("description")
                info = entries[0]
                if not info.get("description"):
                    info["description"] = caption
            duration = info.get("duration")
            if duration and duration > MAX_DURATION:
                raise Fail("too_long", f"The video is {round(duration / 60)} minutes long")
            set_stage("downloading")
            ydl.process_ie_result(info, download=True)
    except Fail:
        raise
    except DownloadError as e:
        raise classify_ytdlp_error(str(e).removeprefix("ERROR: "))

    video = next((p for p in d.glob("video.*") if p.suffix in (".mp4", ".webm", ".mkv", ".mov")), None)
    if not video:
        raise Fail("too_large" if info.get("filesize_approx", 0) > MAX_BYTES else "download_failed",
                   "The video could not be downloaded")
    if video.suffix != ".mp4":
        set_stage("converting")
        r = ffmpeg("-i", str(video), "-c", "copy", str(d / "video.mp4"))
        if r.returncode != 0:
            r = ffmpeg("-i", str(video), "-c:v", "libx264", "-preset", "veryfast", "-c:a", "aac", str(d / "video.mp4"))
        if r.returncode == 0:
            video.unlink()
            video = d / "video.mp4"

    platform = platform_of(info.get("webpage_url") or url) or platform_of(url)
    caption = (info.get("description") or "").strip() or None
    caption_source = "metadata" if caption else None
    if not caption and platform == "instagram":
        caption = instagram_caption(info.get("webpage_url") or url)
        caption_source = "embed" if caption else None

    has_audio = has_stream(video, "a")
    has_video = has_stream(video, "v")
    if has_audio:
        set_stage("extracting audio")
        r = ffmpeg("-i", str(video), "-vn", "-ac", "1", "-ar", "16000", "-c:a", "libopus", "-b:a", "32k",
                   str(d / "audio.ogg"))
        if r.returncode != 0:
            notes.append("The audio could not be extracted.")
            has_audio = False

    thumbnail = False
    if info.get("thumbnail"):
        try:
            _, h, img = http_get(info["thumbnail"], limit=10 * 1024 * 1024, headers={"Accept": "image/*"})
            (d / "thumbnail").write_bytes(img)
            (d / "thumbnail.type").write_text(h.get_content_type() or "image/jpeg")
            thumbnail = True
        except Exception:
            pass
    if not thumbnail and has_video:
        r = ffmpeg("-ss", "1", "-i", str(video), "-frames:v", "1", "-q:v", "3", "-f", "image2",
                   str(d / "thumbnail.jpg"))
        if r.returncode == 0:
            (d / "thumbnail.jpg").replace(d / "thumbnail")
            (d / "thumbnail.type").write_text("image/jpeg")
            thumbnail = True

    duration = duration or probe_duration(video)
    frames = suggested_times(duration) if has_video else []

    uploader = info.get("uploader") or info.get("channel") or info.get("uploader_id")
    return {
        "kind": "video",
        "platform": platform,
        "canonical_url": info.get("webpage_url") or url,
        "title": info.get("title"),
        "uploader": uploader,
        "uploader_url": info.get("uploader_url") or info.get("channel_url"),
        "duration": round(duration, 1) if duration else None,
        "language": info.get("language"),
        "caption": caption,
        "caption_source": caption_source,
        "has_audio": has_audio,
        "has_video": has_video,
        "video_bytes": video.stat().st_size,
        "thumbnail": thumbnail,
        "frame_timestamps": frames,
        "notes": notes,
    }


def run_job(job_id: str, url: str, kind: str):
    stage = {"value": "queued"}

    def set_stage(value: str):
        stage["value"] = value
        write_status(job_id, status="running", stage=value)

    with run_lock:
        sweep()
        set_stage("starting")
        try:
            check_public(url)
            result = run_video(job_id, url, set_stage) if kind == "video" else run_web(job_id, url, set_stage)
            write_status(job_id, status="done", stage="done", result=result)
        except Fail as e:
            write_status(job_id, status="failed", stage=stage["value"], error={"code": e.code, "message": str(e)})
        except Exception as e:
            traceback.print_exc()
            write_status(job_id, status="failed", stage=stage["value"],
                         error={"code": "download_failed" if kind == "video" else "fetch_failed", "message": str(e)})


def frame(job_id: str, t: float) -> str | None:
    video = job_dir(job_id) / "video.mp4"
    if not video.exists():
        return None
    r = subprocess.run(["ffmpeg", "-hide_banner", "-nostdin", "-ss", str(t), "-i", str(video), "-frames:v", "1",
                        "-vf", "scale='if(gt(iw,ih),720,-2)':'if(gt(iw,ih),-2,720)'", "-q:v", "4",
                        "-f", "image2", "-c:v", "mjpeg", "pipe:1"], capture_output=True, timeout=60)
    return base64.b64encode(r.stdout).decode() if r.returncode == 0 and r.stdout else None


# --- HTTP -----------------------------------------------------------------------------------------------------

FILES = {"audio": ("audio.ogg", "audio/ogg"), "video": ("video.mp4", "video/mp4"), "thumbnail": ("thumbnail", None)}


class Handler(BaseHTTPRequestHandler):
    server_version = "recipes-extractor"

    def log_message(self, format, *args):  # noqa: A002 - one line per request
        print(f"{self.command} {self.path.split('?')[0]} -> {args[1] if len(args) > 1 else ''}", flush=True)

    def send_json(self, code: int, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def authorized(self) -> bool:
        if self.path == "/healthz":
            return True
        if TOKEN and self.headers.get("Authorization") == f"Bearer {TOKEN}":
            return True
        self.send_json(401, {"error": "unauthorized"})
        return False

    def route(self):
        parts = [p for p in self.path.split("?")[0].split("/") if p]
        if len(parts) >= 2 and parts[0] == "jobs" and JOB_ID.match(parts[1]):
            return parts[1], parts[2] if len(parts) > 2 else None
        return None, None

    def body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return json.loads(self.rfile.read(min(n, 65536)) or b"{}")

    def do_GET(self):
        if not self.authorized():
            return
        if self.path == "/healthz":
            return self.send_json(200, {"ok": True})
        job_id, sub = self.route()
        if not job_id:
            return self.send_json(404, {"error": "not found"})
        if sub is None:
            status = read_status(job_id)
            return self.send_json(200, status) if status else self.send_json(404, {"error": "no such job"})
        if sub not in FILES:
            return self.send_json(404, {"error": "not found"})
        name, ctype = FILES[sub]
        path = job_dir(job_id) / name
        if not path.exists():
            return self.send_json(404, {"error": "no such file"})
        if ctype is None:
            type_file = job_dir(job_id) / "thumbnail.type"
            ctype = type_file.read_text().strip() if type_file.exists() else "image/jpeg"
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(path.stat().st_size))
        self.end_headers()
        with path.open("rb") as f:
            shutil.copyfileobj(f, self.wfile)

    def do_POST(self):
        if not self.authorized():
            return
        job_id, sub = self.route()
        if not job_id:
            return self.send_json(404, {"error": "not found"})
        try:
            body = self.body()
        except json.JSONDecodeError:
            return self.send_json(400, {"error": "invalid json"})
        if sub is None:
            url, kind = body.get("url"), body.get("kind")
            if not isinstance(url, str) or kind not in ("video", "web"):
                return self.send_json(400, {"error": "url and kind are required"})
            status = read_status(job_id)
            if status and status.get("status") == "running":
                return self.send_json(202, status)
            shutil.rmtree(job_dir(job_id), ignore_errors=True)
            write_status(job_id, status="running", stage="queued")
            threading.Thread(target=run_job, args=(job_id, url, kind), daemon=True).start()
            return self.send_json(202, {"status": "running", "stage": "queued"})
        if sub == "frames":
            ts = body.get("timestamps")
            if not isinstance(ts, list) or not ts or len(ts) > 8:
                return self.send_json(400, {"error": "1-8 timestamps"})
            if not (job_dir(job_id) / "video.mp4").exists():
                return self.send_json(404, {"error": "no video"})
            frames = []
            for t in ts:
                if isinstance(t, (int, float)) and t >= 0:
                    b64 = frame(job_id, float(t))
                    if b64:
                        frames.append({"t": t, "base64": b64})
            return self.send_json(200, {"frames": frames})
        return self.send_json(404, {"error": "not found"})

    def do_DELETE(self):
        if not self.authorized():
            return
        job_id, sub = self.route()
        if not job_id or sub is not None:
            return self.send_json(404, {"error": "not found"})
        shutil.rmtree(job_dir(job_id), ignore_errors=True)
        return self.send_json(200, {"ok": True})


def main():
    if not TOKEN:
        raise SystemExit("EXTRACTOR_TOKEN is required")
    DATA.mkdir(parents=True, exist_ok=True)
    recover()
    print(f"extractor listening on :{PORT}", flush=True)
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
