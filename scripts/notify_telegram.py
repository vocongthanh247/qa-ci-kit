#!/usr/bin/env python3
"""Send separated CI/CD technical alerts and per-portal test reports to Telegram.

On GitLab CI, notifications are split cleanly into two independent channels:
  1. CI Failures (`TELEGRAM_THREAD_CI_FAILURES`): sent ONLY when a pipeline fails due to
     security gates, source standards, build/dependency errors, environment/setup aborts,
     or runner/target infrastructure failures. Pure test-case failures do NOT trigger this.
  2. Test Report (`TELEGRAM_THREAD_GITLAB_OTS_FLI`): sent per portal/surface independently
     (never aggregated across portals) with Pass/Fail/Skipped counts and direct links to
     the centralized Allure portal (`$QA_TRIAGE_PUBLIC_URL/reports/<project>/<portal>/<id>/`)
     and GitLab Test Report.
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

INFRA_REASONS = {
    "runner_system_failure",
    "stuck_or_timeout_failure",
    "scheduler_failure",
    "job_execution_timeout",
    "runner_unsupported",
    "api_failure",
}
CATEGORY_LABELS = {
    "security": "🔐 Security gate",
    "standards": "🧹 Source standards",
    "build": "📦 Build / dependencies",
    "env": "🔌 Test environment / setup",
    "tests": "🧪 Test cases",
    "infra": "🏗️ Runner / target infra",
    "unknown": "❓ Unclassified",
}
CI_FAILURE_CATEGORIES = ["security", "standards", "build", "env", "infra", "unknown"]
SECURITY_JOB_RE = re.compile(r"secret[-_ ]?(scan|detection)|sast|gitleaks", re.I)
STANDARDS_RE = re.compile(
    r"Consumer automation standards check failed|Repository hygiene|check_hygiene|\[no-[a-z-]+\]|"
    r"Source hygiene|vietnamese-in-code",
    re.I,
)
BUILD_RE = re.compile(
    r"npm ERR!|npm error|ERESOLVE|E401|ETARGET|No matching version found|Could not resolve dependencies|"
    r"COMPILATION ERROR|error TS\d+|Cannot find module|BUILD FAILURE|Failed to execute goal.*(compile|resolve)",
    re.I,
)
INFRA_TRACE_RE = re.compile(
    r"PREFLIGHT_FAILED|NAVIGATION_TIMEOUT_AFTER_RELOADS|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|Target closed|"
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


def normalize_portal_name(job_name: str) -> str:
    """Map a CI verify job name (e.g. `ui-chatbox-verify`) to its portal/surface slug."""
    if job_name.endswith("-verify"):
        return job_name[: -len("-verify")]
    return job_name


def classify_job(
    name: str,
    failure_reason: str,
    trace: str,
    suite: dict[str, int] | None = None,
) -> tuple[str, str]:
    """Return (category, short detail) for one failed job."""
    clean = ANSI_PREFIX_RE.sub("", trace)
    if SECURITY_JOB_RE.search(name):
        return "security", "secret/SAST gate rejected the change"
    if failure_reason in INFRA_REASONS:
        return "infra", failure_reason
    if STANDARDS_RE.search(clean):
        match = re.search(r"- \[([a-z-]+)\] ([^\s]+)", clean)
        return "standards", f"{match.group(1)} at {match.group(2)}" if match else "standards check failed"
    preflight = re.search(r"\[PREFLIGHT_FAILED\]\s*(.+)", clean)
    if preflight:
        return "infra", preflight.group(1).strip()[:140]
    if BUILD_RE.search(clean) and not PW_FAILED_RE.search(clean) and not MVN_TESTS_RE.search(clean):
        return "build", "dependency/compile error before tests ran"

    if suite:
        success = int(suite.get("success_count", 0))
        skipped = int(suite.get("skipped_count", 0))
        failed = int(suite.get("failed_count", 0)) + int(suite.get("error_count", 0))
        if success == 0 and skipped > 0 and failed > 0:
            if "NAVIGATION_TIMEOUT_AFTER_RELOADS" in clean:
                return "env", f"setup aborted ({skipped} skipped) — target page/URL unreachable"
            if ENV_RE.search(clean):
                return "env", f"setup aborted ({skipped} skipped) — missing/invalid config or credentials"
            return "env", f"setup aborted before business tests ran ({skipped} skipped)"

    pw_failed = PW_FAILED_RE.search(clean)
    pw_passed = PW_PASSED_RE.search(clean)
    if pw_failed:
        detail = f"{pw_failed.group(1)} failed / {pw_passed.group(1) if pw_passed else '0'} passed"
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


def _resolve_working_header(test_url: str) -> dict[str, str] | None:
    candidates: list[dict[str, str]] = []
    for env_key, header_name in (
        ("GITLAB_PAT", "PRIVATE-TOKEN"),
        ("GITLAB_TOKEN", "PRIVATE-TOKEN"),
        ("CI_JOB_TOKEN", "JOB-TOKEN"),
    ):
        val = os.getenv(env_key, "").strip()
        if val:
            candidates.append({header_name: val})
    for candidate in candidates:
        try:
            _api_get(test_url, candidate)
            return candidate
        except urllib.error.HTTPError as err:
            if err.code in (401, 403):
                continue
            raise
    return None


def analyze_gitlab_pipeline() -> dict[str, object] | None:
    api = os.getenv("CI_API_V4_URL", "").rstrip("/")
    project_id = os.getenv("CI_PROJECT_ID", "")
    pipeline_id = os.getenv("CI_PIPELINE_ID", "")
    parent_web_url = os.getenv("CI_PIPELINE_URL", "").strip()
    if not (api and project_id and pipeline_id):
        return None
    base = f"{api}/projects/{project_id}"
    try:
        header = _resolve_working_header(f"{base}/pipelines/{pipeline_id}/bridges?per_page=100")
        if not header:
            print("Failure analysis skipped: no token authorized to read pipeline API")
            return None

        pipelines: list[tuple[str, str]] = [(pipeline_id, parent_web_url)]
        bridges = _api_get(f"{base}/pipelines/{pipeline_id}/bridges?per_page=100", header)
        for bridge in bridges:
            child = bridge.get("downstream_pipeline") or {}
            if child.get("id"):
                pipelines.append((str(child["id"]), child.get("web_url") or parent_web_url))

        ci_failures: dict[str, list[tuple[str, str, str]]] = {}
        portal_reports: list[dict[str, object]] = []

        for pid, p_web_url in pipelines:
            jobs = _api_get(f"{base}/pipelines/{pid}/jobs?per_page=100", header)
            suites_by_job_id: dict[int, dict[str, int]] = {}
            suites_by_name: dict[str, dict[str, int]] = {}
            try:
                summary = _api_get(f"{base}/pipelines/{pid}/test_report_summary", header)
                for s in summary.get("test_suites", []):
                    suites_by_name[s.get("name", "")] = s
                    for bid in s.get("build_ids", []):
                        suites_by_job_id[int(bid)] = s
            except Exception:  # noqa: BLE001 - summary is optional
                pass

            for job in jobs:
                j_id = int(job["id"])
                j_name = job.get("name", "")
                j_url = job.get("web_url", "")
                status = job.get("status", "")
                if status in ("created", "pending", "running", "skipped", "canceled", "manual"):
                    continue

                suite = suites_by_job_id.get(j_id) or suites_by_name.get(j_name)
                has_archive = any(
                    (artifact.get("file_type") in {"archive"}) for artifact in job.get("artifacts", [])
                )
                is_verify_job = j_name.endswith("-verify") or j_name == "test"
                trace = ""
                if status == "failed" or (has_archive and is_verify_job):
                    try:
                        trace = _api_get(f"{base}/jobs/{j_id}/trace", header, as_text=True)[-60000:]
                    except Exception:  # noqa: BLE001
                        trace = ""

                category = ""
                detail = ""
                if status == "failed":
                    category, detail = classify_job(
                        j_name, job.get("failure_reason", "") or "", trace, suite=suite
                    )
                    if category != "tests":
                        ci_failures.setdefault(category, []).append((j_name, detail, j_url))

                if is_verify_job and suite and int(suite.get("total_count", 0)) > 0:
                    if category == "env":
                        continue
                    portal = normalize_portal_name(j_name)
                    allure_match = re.search(r"(\S*allure-report)/:\s+found\s+\d+", trace)
                    allure_rel = f"{allure_match.group(1)}/index.html" if allure_match else None
                    failed_cnt = int(suite.get("failed_count", 0)) + int(suite.get("error_count", 0))
                    known_lines = {
                        ln.strip()
                        for ln in trace.splitlines()
                        if ("@known-bug" in ln.lower() or "known-bug" in ln.lower())
                        and ("›" in ln or "[ERROR]" in ln)
                    }
                    known_cnt = min(failed_cnt, len(known_lines)) if failed_cnt > 0 else 0
                    portal_reports.append(
                        {
                            "portal": portal,
                            "pipeline_id": pid,
                            "job_name": j_name,
                            "job_url": j_url,
                            "test_report_url": f"{p_web_url}/test_report" if p_web_url else "",
                            "allure_rel": allure_rel,
                            "success": int(suite.get("success_count", 0)),
                            "failed": failed_cnt,
                            "known_bugs": known_cnt,
                            "skipped": int(suite.get("skipped_count", 0)),
                            "total": int(suite.get("total_count", 0)),
                            "duration_s": round(float(suite.get("total_time", 0.0)), 1),
                        }
                    )

        return {"ci_failures": ci_failures, "portal_reports": portal_reports}
    except Exception as error:  # noqa: BLE001 - never block the notification
        print(f"Failure analysis skipped: {error}")
        return None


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
        "pipeline_id": os.getenv("CI_PIPELINE_ID", "").strip(),
    }


def _header_lines(title_line: str, ctx: dict[str, str]) -> list[str]:
    commit_line = f"<code>{html.escape(ctx['commit_sha'])}</code>"
    if ctx["commit_title"]:
        commit_line += f" — {html.escape(ctx['commit_title'])}"
    link_html = (
        f'<a href="{html.escape(ctx["url"], quote=True)}">View pipeline</a>'
        if ctx["url"]
        else "Unavailable"
    )
    return [
        title_line,
        f"<b>Branch:</b> <code>{html.escape(ctx['branch'])}</code>",
        f"<b>Commit:</b> {commit_line}",
        f"<b>Author:</b> <code>{html.escape(ctx['author'])}</code>",
        f"<b>Pipeline:</b> {link_html}",
    ]


def _send_telegram(token: str, chat_id: str, thread_id: str, text: str) -> None:
    body: dict[str, object] = {
        "chat_id": chat_id,
        "text": text,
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


def _resolve_portal_thread(portal: str, fallback: str) -> str:
    """Resolve optional per-portal topic via `TELEGRAM_THREAD_<PORTAL>` (product-neutral)."""
    base = re.sub(r"^(?:ui|api|portal|workflow|mobile)[-_]+", "", portal.strip().lower())
    underscored = re.sub(r"[^a-z0-9]+", "_", base).strip("_").upper()
    compact = underscored.replace("_", "")
    for key in (underscored, compact):
        if not key:
            continue
        val = os.getenv(f"TELEGRAM_THREAD_{key}", "").strip()
        if val:
            return val
    return fallback


def build_gitlab_messages(ctx: dict[str, str], analysis: dict[str, object] | None) -> list[tuple[str, str]]:
    """Return list of `(thread_id, html_message)` separated into CI Failures vs Per-Portal Test Reports."""
    project_thread = (
        os.getenv("TELEGRAM_THREAD_GITLAB_OTS_FLI", "").strip()
        or os.getenv("TELEGRAM_THREAD_ID", "").strip()
    )
    ci_fail_thread = os.getenv("TELEGRAM_THREAD_CI_FAILURES", "").strip() or project_thread
    public_report_base = os.getenv("QA_TRIAGE_PUBLIC_URL", "").strip().rstrip("/")
    raw_status = os.getenv("TELEGRAM_STATUS", "UNKNOWN").strip().upper()

    if not analysis:
        target = ci_fail_thread if raw_status in ("FAILED", "FAILURE") else project_thread
        lines = _header_lines(
            f"{ctx['icon']} <b>{html.escape(ctx['label'])}</b> · <code>{html.escape(ctx['project'])}</code> ({ctx['platform']})",
            ctx,
        )
        return [(target, "\n".join(lines))]

    ci_failures: dict[str, list[tuple[str, str, str]]] = analysis["ci_failures"]  # type: ignore[assignment]
    portal_reports: list[dict[str, object]] = analysis["portal_reports"]  # type: ignore[assignment]
    messages: list[tuple[str, str]] = []

    if ci_failures:
        lines = _header_lines(
            f"❌ <b>CI FAILED</b> · <code>{html.escape(ctx['project'])}</code> ({ctx['platform']})",
            ctx,
        )
        lines.append("<b>Cause (Pipeline / Gate / Env):</b>")
        for category in CI_FAILURE_CATEGORIES:
            for job_name, detail, job_url in ci_failures.get(category, []):
                label = CATEGORY_LABELS[category]
                job_link = (
                    f'<a href="{html.escape(job_url, quote=True)}">{html.escape(job_name)}</a>'
                    if job_url
                    else f"<code>{html.escape(job_name)}</code>"
                )
                lines.append(f"• {label} · {job_link}: <code>{html.escape(detail[:110])}</code>")
        messages.append((ci_fail_thread, "\n".join(lines)))

    for rep in portal_reports:
        portal = str(rep["portal"])
        failed_cnt = int(rep["failed"])  # type: ignore[arg-type]
        known_cnt = int(rep.get("known_bugs", 0))  # type: ignore[arg-type]
        new_failed_cnt = max(0, failed_cnt - known_cnt)
        success_cnt = int(rep["success"])  # type: ignore[arg-type]
        skipped_cnt = int(rep["skipped"])  # type: ignore[arg-type]
        total_cnt = int(rep["total"])  # type: ignore[arg-type]
        duration_s = rep["duration_s"]
        if failed_cnt == 0:
            badge = "✅"
            status_text = "ALL PASSED"
        elif new_failed_cnt == 0 and known_cnt > 0:
            badge = "🐛"
            status_text = f"{known_cnt} KNOWN BUG (0 NEW)"
        elif known_cnt > 0:
            badge = "🧪"
            status_text = f"{new_failed_cnt} NEW · {known_cnt} KNOWN"
        else:
            badge = "🧪"
            status_text = f"{failed_cnt} FAILED"

        lines = _header_lines(
            f"{badge} <b>TEST REPORT · {html.escape(portal)}</b> (<code>{html.escape(status_text)}</code>)",
            ctx,
        )
        known_part = f" · 🐛 {known_cnt} known" if known_cnt > 0 else ""
        lines.append(
            f"<b>Summary:</b> ✅ {success_cnt} · ❌ {new_failed_cnt}{known_part} · ⏭ {skipped_cnt} · total {total_cnt} ({duration_s}s)"
        )

        report_links: list[str] = []
        rep_pid = str(rep.get("pipeline_id") or ctx["pipeline_id"])
        if public_report_base and rep_pid:
            allure_url = f"{public_report_base}/reports/{ctx['project']}/{portal}/{rep_pid}/"
            report_links.append(f'<a href="{html.escape(allure_url, quote=True)}">Allure Report</a>')
        elif rep["job_url"] and rep["allure_rel"]:
            artifact_url = f"{rep['job_url']}/artifacts/file/{rep['allure_rel']}"
            report_links.append(f'<a href="{html.escape(artifact_url, quote=True)}">Allure Artifact</a>')

        if rep["job_url"]:
            report_links.append(
                f'<a href="{html.escape(str(rep["job_url"]), quote=True)}">Job Log</a>'
            )
        if report_links:
            lines.append("<b>Reports:</b> " + " · ".join(report_links))
        target_thread = _resolve_portal_thread(portal, project_thread)
        messages.append((target_thread, "\n".join(lines)))

    if not messages:
        if raw_status in ("FAILED", "FAILURE"):
            title = f"❌ <b>CI FAILED</b> · <code>{html.escape(ctx['project'])}</code> ({ctx['platform']})"
            target = ci_fail_thread
        else:
            title = f"✅ <b>CI PASSED</b> · <code>{html.escape(ctx['project'])}</code> ({ctx['platform']})"
            target = project_thread
        lines = _header_lines(title, ctx)
        lines.append("<i>No module test suites affected; all CI validation gates passed.</i>")
        messages.append((target, "\n".join(lines)))

    return messages


def main() -> None:
    token = os.getenv("TELEGRAM_BOT_TOKEN", "").strip()
    chat_id = (os.getenv("TELEGRAM_CHAT_ID", "") or os.getenv("TELEGRAM_CHAT_GITLAB_OTS_FLI", "")).strip()

    if not token or not chat_id:
        print("Telegram credentials not configured; skipping notification.")
        return

    ctx = resolve_context()
    if ctx["platform"] == "GitLab":
        analysis = analyze_gitlab_pipeline()
        messages = build_gitlab_messages(ctx, analysis)
        for thread_id, text in messages:
            _send_telegram(token, chat_id, thread_id, text)
        print(f"Telegram notification sent ({len(messages)} message(s)).")
        return

    thread_id = os.getenv("TELEGRAM_THREAD_ID", "").strip()
    lines = _header_lines(
        f"{ctx['icon']} <b>{html.escape(ctx['label'])}</b> · <code>{html.escape(ctx['project'])}</code> ({ctx['platform']})",
        ctx,
    )
    _send_telegram(token, chat_id, thread_id, "\n".join(lines))
    print("Telegram notification sent.")


if __name__ == "__main__":
    main()
