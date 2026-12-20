# 0012. Hosting and deployment

**Status:** Accepted

## Context

Hetzner CAX11 (ARM64) runs Coolify. The setup is the same as `apply-crm.buryakov.pro`: a Cloudflare DNS-only (grey cloud) record pointing at the VPS (`91.98.20.87`), with TLS from Coolify/Traefik via Let's Encrypt. You may enable the proxy later. You set up the DB and buckets manually.

## Decision

- **Domain:** `recipes.buryakov.pro`, an A record to `91.98.20.87`, grey cloud. If the proxy is enabled later, the SSL mode must be **Full (strict)**. The app trusts `CF-Connecting-IP` / `X-Forwarded-For` only from the proxy, for rate limiting.
- **Repo:** public `github.com/<you>/recipes`, created with `gh`, and linked to Coolify through the existing GitHub App.
- **Deploy (revised Dec 2026):** GitHub Actions builds the images and Coolify only runs them, so the small VPS never
  builds. Every CI run builds both images (app and the ADR 0016 extractor) natively on arm64. A push to `main` pushes
  them to `ghcr.io/arkadyburyakov/recipes` and `…/recipes-extractor`, tagged with the commit sha. When tests **and**
  builds pass, the `deploy` job moves the `main` tag to that sha and calls Coolify's deploy API (`POST /api/v1/deploy`) for both resources.
  Deploys are now **gated on tests**, reversing the original "CI is informational" (round-2 H3). Rolling back means
  pointing a Coolify resource at an older sha tag.
- **Coolify setup:** two *Docker Image* resources pulling `…:main` (public packages, no registry login), with
  auto-deploy from git turned off. GitHub holds `vars.COOLIFY_URL`, `vars.COOLIFY_UUIDS` (both resource UUIDs,
  comma-separated) and `secrets.COOLIFY_TOKEN` (a Coolify API token with deploy permission). Without them the deploy job
  tags the images and stops with a warning.
- **CI notifications:** a `notify` job posts to Telegram (`secrets.TELEGRAM_BOT_API_TOKEN`, `secrets.TELEGRAM_CHAT_ID`)
  after every push run on `main`, and on failure for other branches. The chat is shared with Coolify, so each message
  starts with "GitHub CI · ArkadyBuryakov/recipes" and shows the commit, the test/image/deploy results, the failing
  test names (`.github/scripts/ci-failures.sh`) and a link to the run.
- **Build:** a multi-stage `Dockerfile` on `oven/bun` (install → build → slim runtime), for `linux/arm64`, built in CI on `ubuntu-24.04-arm` with the GitHub Actions layer cache. Healthcheck at `GET /healthz` (checks the DB).
- **DB migrations** run on container start, before the server listens. If a migration fails, the container fails and Coolify keeps the old one running.
- **Images:** Hetzner Object Storage, Nuremberg (`nbg1`), in a private bucket. Images are served through the app at `/img/:key`, with long-lived cache headers, so the bucket never needs to be public and a proxy or CDN can cache it later.
- **Backups:** Coolify's scheduled Postgres backups to the backup bucket (daily, keep 30 days).
- **Env:**

  | Area | Variables |
  | --- | --- |
  | Core | `DATABASE_URL`, `PUBLIC_URL` |
  | Auth | `BETTER_AUTH_SECRET`, `ADMIN_EMAIL`, `ADMIN_PASSWORD` |
  | Images | `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY` |
  | Push | `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` |
  | Import (0016) | `SECRETS_KEY` (back it up with the DB dump), `EXTRACTOR_URL`, `EXTRACTOR_TOKEN`, `GEMINI_MODEL`; the extractor service gets the same `EXTRACTOR_TOKEN` |

## Consequences

- A broken `main` no longer deploys, but a deploy now waits for the full CI run (tests + both image builds, a few minutes).
- The server only pulls images: no build CPU or disk churn on the CAX11. GHCR is free for public packages.
- Restoring needs both the DB dump and the images bucket.
