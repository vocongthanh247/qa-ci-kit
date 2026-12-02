#!/usr/bin/env python3
"""Send a unified, international-standard CI/CD notification to Telegram.

Supports both GitLab CI and GitHub Actions with an identical message layout:
  <icon> CI <STATUS> · <repo> (<Platform>)
  Branch: <branch>
  Commit: <short-sha> — <commit subject>
  Author: <actor>
  Link: View pipeline
"""

from __future__ import annotations

import html
import json
import os
import urllib.error
import urllib.parse
import urllib.request

STATUS_MAP = {
    "SUCCESS": ("✅", "CI PASSED"),
    "PASSED": ("✅", "CI PASSED"),
    "FAILED": ("❌", "CI FAILED"),
    "FAILURE": ("❌", "CI FAILED"),
    "CANCELLED": ("⚠️", "CI CANCELLED"),
    "CANCELED": ("⚠️", "CI CANCELLED"),
}


def resolve_context() -> dict[str, str]:
    """Chuẩn hoá metadata CI giữa GitLab CI và GitHub Actions thành một định dạng duy nhất."""
    if os.getenv("GITHUB_ACTIONS") == "true":
        repo_full = os.getenv("GITHUB_REPOSITORY", "unknown")
        project = repo_full.rsplit("/", 1)[-1]
        branch = os.getenv("GITHUB_REF_NAME", "unknown")
        commit_sha = os.getenv("GITHUB_SHA", "unknown")[:7]
        commit_title = os.getenv("COMMIT_TITLE", "").strip().splitlines()[0] if os.getenv("COMMIT_TITLE") else ""
        author = os.getenv("GITHUB_ACTOR", "unknown")
        server = os.getenv("GITHUB_SERVER_URL", "https://github.com").rstrip("/")
        run_id = os.getenv("GITHUB_RUN_ID", "")
        url = f"{server}/{repo_full}/actions/runs/{run_id}" if run_id else ""
        platform = "GitHub"
    else:
        project = os.getenv("CI_PROJECT_NAME", "unknown")
        branch = os.getenv("CI_COMMIT_REF_NAME", "unknown")
        commit_sha = os.getenv("CI_COMMIT_SHA", os.getenv("CI_COMMIT_SHORT_SHA", "unknown"))[:7]
        commit_title = os.getenv("CI_COMMIT_TITLE", "").strip()
        author = os.getenv("GITLAB_USER_LOGIN") or os.getenv("CI_COMMIT_AUTHOR", "unknown")
        url = os.getenv("CI_PIPELINE_URL", "").strip()
        platform = "GitLab"

    raw_status = os.getenv("TELEGRAM_STATUS", "UNKNOWN").strip().upper()
    icon, label = STATUS_MAP.get(raw_status, ("🔔", f"CI {raw_status}"))

    return {
        "icon": icon,
        "label": label,
        "platform": platform,
        "project": project,
        "branch": branch,
        "commit_sha": commit_sha,
        "commit_title": commit_title[:72],
        "author": author,
        "url": url,
    }


def main() -> None:
    token = os.getenv("TELEGRAM_BOT_TOKEN", "").strip()
    chat_id = os.getenv("TELEGRAM_CHAT_ID", "").strip()
    thread_id = os.getenv("TELEGRAM_THREAD_ID", "").strip()

    if not token or not chat_id:
        print("Telegram credentials not configured; skipping notification.")
        return

    ctx = resolve_context()
    commit_line = f"<code>{html.escape(ctx['commit_sha'])}</code>"
    if ctx["commit_title"]:
        commit_line += f" — {html.escape(ctx['commit_title'])}"

    link_html = (
        f'<a href="{html.escape(ctx["url"], quote=True)}">View pipeline</a>'
        if ctx["url"]
        else "Unavailable"
    )

    lines = [
        f"{ctx['icon']} <b>{html.escape(ctx['label'])}</b> · <code>{html.escape(ctx['project'])}</code> ({ctx['platform']})",
        f"<b>Branch:</b> <code>{html.escape(ctx['branch'])}</code>",
        f"<b>Commit:</b> {commit_line}",
        f"<b>Author:</b> <code>{html.escape(ctx['author'])}</code>",
        f"<b>Link:</b> {link_html}",
    ]

    body: dict[str, object] = {
        "chat_id": chat_id,
        "text": "\n".join(lines),
        "parse_mode": "HTML",
        "disable_web_page_preview": True,
    }
    if thread_id:
        body["message_thread_id"] = thread_id

    payload = json.dumps(body).encode("utf-8")
    request = urllib.request.Request(
        f"https://api.telegram.org/bot{token}/sendMessage",
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            result = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        raise SystemExit(f"Telegram API returned HTTP {error.code}") from None
    except urllib.error.URLError as error:
        raise SystemExit(f"Could not reach Telegram API: {error.reason}") from None
    if not result.get("ok"):
        raise SystemExit("Telegram API rejected the notification")
    print("Telegram notification sent.")


if __name__ == "__main__":
    main()
