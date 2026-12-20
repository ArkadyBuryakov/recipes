"""CI status to Telegram (ADR 0012). The chat is shared with Coolify, so every message names GitHub CI and the repo.

Reads the job results and the collected test failures from the environment (see the `notify` job in ci.yml).
With DRY_RUN=1 it prints the message instead of sending it.
"""

import html
import json
import os
import urllib.request

e = os.environ
ICON = {"success": "✅", "failure": "❌", "cancelled": "⏹", "skipped": "⏭"}


def message() -> str:
    test, images, deploy = e.get("TEST", ""), e.get("IMAGES", ""), e.get("DEPLOY", "")
    branch = e.get("BRANCH", "")
    if e.get("DEPLOYED") == "false":
        deploy = "skipped"
    if "failure" in (test, images, deploy):
        what = "tests failed" if test == "failure" else "image build failed" if images == "failure" else "deploy failed"
        headline = f"❌ {what}"
    elif "cancelled" in (test, images, deploy):
        headline = "⏹ cancelled"
    elif branch == "main" and e.get("DEPLOYED") == "true":
        headline = "✅ deployed"
    elif branch == "main":
        headline = "✅ passed, images pushed (Coolify deploy not configured)"
    else:
        headline = "✅ passed"

    commit = (e.get("COMMIT") or "").splitlines()
    lines = [
        f"<b>GitHub CI · {html.escape(e.get('REPO', ''))}</b>",
        f"{headline} on <code>{html.escape(branch)}</code>",
        f"{html.escape(commit[0][:120] if commit else '')} "
        f"(<code>{e.get('SHA', '')[:7]}</code>, {html.escape(e.get('ACTOR', ''))})",
        f"Tests {ICON.get(test, test)} · Images {ICON.get(images, images)} · Deploy {ICON.get(deploy, deploy)}",
    ]
    failures = (e.get("FAILURES") or "").strip()
    if failures:
        lines.append(f"<pre>{html.escape(failures[:2500])}</pre>")
    lines.append(f'<a href="{html.escape(e.get("RUN_URL", ""), quote=True)}">Open the run</a>')
    return "\n".join(lines)


def main():
    text = message()
    if e.get("DRY_RUN"):
        print(text)
        return
    token, chat = e.get("TELEGRAM_BOT_API_TOKEN"), e.get("TELEGRAM_CHAT_ID")
    if not token or not chat:
        print("Telegram secrets not set; skipping")
        return
    body = json.dumps({"chat_id": chat, "text": text, "parse_mode": "HTML", "disable_web_page_preview": True})
    req = urllib.request.Request(f"https://api.telegram.org/bot{token}/sendMessage", data=body.encode(),
                                 headers={"Content-Type": "application/json"})
    urllib.request.urlopen(req, timeout=20).read()
    print("sent")


if __name__ == "__main__":
    main()
