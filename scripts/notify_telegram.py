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
import re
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


# --------------------------------------------------------------------------------------
# Failure analysis: separates "test cases are red" from "pipeline broke for another reason".
# Every network call is best-effort; any error falls back to the plain notification.
# --------------------------------------------------------------------------------------
INFRA_REASONS = {
    "runner_system_failure",
    "stuck_or_timeout_failure",
    "scheduler_failure",
    "job_execution_timeout",
    "runner_unsupported",
    "api_failure",
}
CATEGORY_LABELS = {
    "security": "\U0001f510 Security gate",
    "standards": "\U0001f9f9 Source standards",
    "build": "\U0001f4e6 Build / dependencies",
    "env": "\U0001f50c Test environment / config",
    "tests": "\U0001f9ea Test cases",
    "infra": "\U0001f3d7\ufe0f Runner / target infra",
    "unknown": "\u2753 Unclassified",
}
CATEGORY_ORDER = ["security", "standards", "build", "env", "tests", "infra", "unknown"]
SECURITY_JOB_RE = re.compile(r"secret[-_ ]?(scan|detection)|sast|gitleaks", re.I)
STANDARDS_RE = re.compile(
    r"Consumer automation standards check failed|Repository hygiene|check_hygiene|\[no-[a-z-]+\]|"
    r"Source hygiene|vietnamese-in-code",
    re.I,
)
BUILD_RE = re.compile(
    r"npm ERR!|npm error|ERESOLVE|E401|Could not resolve dependencies|COMPILATION ERROR|"
    r"error TS\d+|Cannot find module|BUILD FAILURE|Failed to execute goal.*(compile|resolve)",
    re.I,
)
INFRA_TRACE_RE = re.compile(
    r"NAVIGATION_TIMEOUT_AFTER_RELOADS|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|Target closed|"
    r"browser has been closed|out of memory|OOM",
    re.I,
)
ENV_RE = re.compile(
    r"ConfigurationError|Missing required configuration|Failed to provision|\(401\)|"
    r"401 Unauthorized|\b403 Forbidden",
    re.I,
)
PW_FAILED_RE = re.compile(r"^\s*(\d+) failed\s*$", re.M)
PW_PASSED_RE = re.compile(r"^\s*(\d+) passed", re.M)
MVN_TESTS_RE = re.compile(r"Tests run: (\d+), Failures: (\d+), Errors: (\d+), Skipped: (\d+)")
ANSI_PREFIX_RE = re.compile(r"^\S+Z \d{2}[OE][+ ]?", re.M)


def classify_job(name: str, failure_reason: str, trace: str) -> tuple[str, str]:
    """Return (category, short detail) for one failed job."""
    clean = ANSI_PREFIX_RE.sub("", trace)
    if SECURITY_JOB_RE.search(name):
        return "security", "secret/SAST gate rejected the change"
    if failure_reason in INFRA_REASONS:
        return "infra", failure_reason
    if STANDARDS_RE.search(clean):
        match = re.search(r"- \[([a-z-]+)\] ([^\s]+)", clean)
        return "standards", f"{match.group(1)} at {match.group(2)}" if match else "standards check failed"
    if BUILD_RE.search(clean) and not PW_FAILED_RE.search(clean):
        return "build", "dependency/compile error before tests ran"
    failed = PW_FAILED_RE.search(clean)
    passed = PW_PASSED_RE.search(clean)
    if failed:
        detail = f"{failed.group(1)} failed / {passed.group(1) if passed else '0'} passed"
        env_hits = len(ENV_RE.findall(clean))
        if env_hits:
            return "tests", detail + f" (incl. credential/config errors: {env_hits} log hits)"
        return "tests", detail
    mvn = MVN_TESTS_RE.findall(clean)
    if mvn:
        run, fail, err, _skip = (sum(int(row[i]) for row in mvn) for i in range(4))
        if fail + err:
            return "tests", f"{fail + err} failed of {run} run"
    if INFRA_TRACE_RE.search(clean):
        return "infra", "navigation/network/memory symptoms"
    return "unknown", "see job log"


def _api_get(url: str, token_header: dict[str, str], as_text: bool = False):
    request = urllib.request.Request(url, headers=token_header)
    with urllib.request.urlopen(request, timeout=15) as response:
        body = response.read().decode("utf-8", errors="replace")
    return body if as_text else json.loads(body)


def analyze_gitlab_pipeline() -> dict[str, object] | None:
    api = os.getenv("CI_API_V4_URL", "").rstrip("/")
    project_id = os.getenv("CI_PROJECT_ID", "")
    pipeline_id = os.getenv("CI_PIPELINE_ID", "")
    if not (api and project_id and pipeline_id):
        return None
    pat = os.getenv("GITLAB_TOKEN", "").strip()
    header = {"PRIVATE-TOKEN": pat} if pat else {"JOB-TOKEN": os.getenv("CI_JOB_TOKEN", "")}
    base = f"{api}/projects/{project_id}"
    try:
        pipeline_ids = [pipeline_id]
        bridges = _api_get(f"{base}/pipelines/{pipeline_id}/bridges?per_page=100", header)
        for bridge in bridges:
            child = (bridge.get("downstream_pipeline") or {}).get("id")
            if child:
                pipeline_ids.append(str(child))

        causes: dict[str, list[str]] = {}
        totals = {"count": 0, "success": 0, "failed": 0, "skipped": 0, "error": 0}
        reports: list[tuple[str, str]] = []
        for pid in pipeline_ids:
            jobs = _api_get(f"{base}/pipelines/{pid}/jobs?per_page=100", header)
            try:
                summary = _api_get(f"{base}/pipelines/{pid}/test_report_summary", header)["total"]
                for key in totals:
                    totals[key] += int(summary.get(key, 0))
            except Exception:  # noqa: BLE001 - summary is optional
                pass
            for job in jobs:
                if job.get("status") == "failed":
                    try:
                        trace = _api_get(f"{base}/jobs/{job['id']}/trace", header, as_text=True)[-60000:]
                    except Exception:  # noqa: BLE001
                        trace = ""
                    category, detail = classify_job(
                        job.get("name", ""), job.get("failure_reason", "") or "", trace
                    )
                    causes.setdefault(category, []).append(f"{job['name']}: {detail}")
                has_report = any(
                    (artifact.get("file_type") in {"archive"}) for artifact in job.get("artifacts", [])
                )
                if has_report and job.get("name", "").endswith("-verify") or job.get("name") == "test":
                    reports.append((job["name"], job.get("web_url", "")))
        return {"causes": causes, "totals": totals, "reports": reports}
    except Exception as error:  # noqa: BLE001 - never block the notification
        print(f"Failure analysis skipped: {error}")
        return None


def render_analysis(analysis: dict[str, object] | None, pipeline_url: str) -> list[str]:
    if not analysis:
        return []
    lines: list[str] = []
    causes: dict[str, list[str]] = analysis["causes"]  # type: ignore[assignment]
    totals: dict[str, int] = analysis["totals"]  # type: ignore[assignment]
    if causes:
        lines.append("<b>Failure breakdown:</b>")
        for category in CATEGORY_ORDER:
            for entry in causes.get(category, []):
                lines.append(f"• {CATEGORY_LABELS[category]} — <code>{html.escape(entry[:120])}</code>")
        only_tests = set(causes) <= {"tests"}
        lines.append(
            "<i>Pipeline is red only because test cases are red; infrastructure and gates are healthy.</i>"
            if only_tests
            else "<i>Pipeline broke for non-test reasons too; fix those before reading test results.</i>"
        )
    if totals["count"]:
        lines.append(
            f"<b>Tests:</b> ✅ {totals['success']} · ❌ {totals['failed'] + totals['error']} · "
            f"⏭ {totals['skipped']} · total {totals['count']}"
        )
    links = []
    if pipeline_url:
        links.append(f'<a href="{html.escape(pipeline_url + "/test_report", quote=True)}">Test report</a>')
    for name, job_url in analysis["reports"]:  # type: ignore[union-attr]
        if job_url:
            links.append(
                f'<a href="{html.escape(job_url + "/artifacts/browse", quote=True)}">{html.escape(name)} artifacts</a>'
            )
    if links:
        lines.append("<b>Reports:</b> " + " · ".join(links))
    return lines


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
    if ctx["platform"] == "GitLab":
        lines.extend(render_analysis(analyze_gitlab_pipeline(), ctx["url"]))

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
