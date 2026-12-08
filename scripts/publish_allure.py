#!/usr/bin/env python3
"""Canonical Allure 3 publisher & lightweight static Report Hub generator (product-neutral).

Usage:
  python3 /Users/Shared/qa-ci-kit/scripts/publish_allure.py \
      --results allure-results --output allure-report --surface portal-gconnect
  python3 /Users/Shared/qa-ci-kit/scripts/publish_allure.py --rebuild-index-only
"""
from __future__ import annotations

import argparse
import fcntl
import html
import json
import os
import re
import shutil
import subprocess
import sys
from datetime import datetime
from pathlib import Path
from urllib.parse import urlparse

DEFAULT_CATEGORIES = [
    {
        "name": "Server Error (HTTP 5xx)",
        "matchedStatuses": ["failed", "broken"],
        "messageRegex": r".*(?:got 5\d\d|HTTP 5\d\d|status(?: code)?[: ]+5\d\d|Internal Server Error|Bad Gateway|Service Unavailable).*",
    },
    {
        "name": "Auth & Permission (401 / 403)",
        "matchedStatuses": ["failed", "broken"],
        "messageRegex": r".*(?:got 401|got 403|HTTP 401|HTTP 403|Unauthorized|Forbidden|Authentication request failed).*",
    },
    {
        "name": "Network & Timeout",
        "matchedStatuses": ["failed", "broken"],
        "messageRegex": r".*(?:Timeout|Timed out|ConnectException|UnresolvedAddressException|ECONNREFUSED|ENOTFOUND|NAVIGATION_TIMEOUT_AFTER_RELOADS).*",
    },
    {
        "name": "UI Locator / Selector",
        "matchedStatuses": ["failed", "broken"],
        "messageRegex": r".*(?:strict mode violation|waiting for locator|LOCATOR-TBD|TESTID-ĐỀ-NGHỊ|Element is not attached).*",
    },
    {
        "name": "Business / Assertion Failure",
        "matchedStatuses": ["failed"],
        "messageRegex": r".*(?:AssertionError|expected \[|expect\(|toBeVisible|toContainText|toHaveText|toEqual).*",
    },
]


def _extract_safe_origin(raw_url: str) -> str:
    if not raw_url:
        return ""
    parsed = urlparse(raw_url.strip())
    if parsed.scheme in ("http", "https") and parsed.hostname:
        port = f":{parsed.port}" if parsed.port else ""
        return f"{parsed.scheme}://{parsed.hostname}{port}"
    return ""


def _detect_target_origin(explicit_url: str) -> str:
    for candidate in (
        explicit_url,
        os.getenv("BASE_URL", ""),
        os.getenv("API_BASE_URL", ""),
    ):
        origin = _extract_safe_origin(candidate)
        if origin:
            return origin

    for prop_path in (Path("config-local.properties"), Path("config-local")):
        if prop_path.is_file():
            for line in prop_path.read_text(encoding="utf-8", errors="ignore").splitlines():
                stripped = line.strip()
                if not stripped or stripped.startswith("#"):
                    continue
                if re.match(r"^(?:api\.base-url|BASE_URL)\s*=", stripped):
                    val = stripped.split("=", 1)[1].strip()
                    origin = _extract_safe_origin(val)
                    if origin:
                        return origin
    return ""


def _infer_env_label(origin: str) -> str:
    explicit = os.getenv("TEST_ENV", "").strip().upper()
    if explicit:
        return explicit
    low = origin.lower()
    for tag in ("dev", "qc", "staging", "uat", "prod"):
        if re.search(rf"(?:^|[./-]){tag}(?:[./-]|$)", low):
            return tag.upper()
    return "LOCAL" if ("localhost" in low or "127.0.0.1" in low) else "CI"


def _write_metadata(results_dir: Path, project: str, surface: str, origin: str, env_label: str) -> None:
    env_file = results_dir / "environment.properties"
    lines = [
        f"Environment={env_label}",
        f"Project={project}",
        f"Surface={surface}",
    ]
    if origin:
        lines.append(f"Target={origin}")
    branch = os.getenv("CI_COMMIT_REF_NAME", "").strip()
    if branch:
        lines.append(f"Branch={branch}")
    sha = os.getenv("CI_COMMIT_SHA", "").strip()[:7]
    if sha:
        lines.append(f"Commit={sha}")
    pid = os.getenv("CI_PIPELINE_ID", "").strip()
    if pid:
        lines.append(f"Pipeline={pid}")
    env_file.write_text("\n".join(lines) + "\n", encoding="utf-8")

    cat_file = results_dir / "categories.json"
    if not cat_file.exists():
        cat_file.write_text(json.dumps(DEFAULT_CATEGORIES, indent=2, ensure_ascii=False), encoding="utf-8")


def _find_allure_cmd(results_dir: Path) -> list[str]:
    for rel in (results_dir.parent / "node_modules/.bin/allure", Path("node_modules/.bin/allure")):
        if rel.is_file() and os.access(rel, os.X_OK):
            return [str(rel)]
    global_bin = shutil.which("allure")
    if global_bin:
        return [global_bin]
    return ["npx", "--yes", "allure@3"]


def _read_latest_stats(surface_dir: Path) -> dict[str, object]:
    stats: dict[str, object] = {"passed": 0, "failed": 0, "skipped": 0, "total": 0, "env": "", "updated": ""}
    hist = surface_dir / "history.jsonl"
    if hist.is_file():
        last_line = ""
        for ln in hist.read_text(encoding="utf-8", errors="ignore").splitlines():
            if ln.strip():
                last_line = ln.strip()
        if last_line:
            try:
                entry = json.loads(last_line)
                test_results = entry.get("testResults", {})
                if isinstance(test_results, dict):
                    for tr in test_results.values():
                        st = str(tr.get("status", "")).lower()
                        if st == "passed":
                            stats["passed"] = int(stats["passed"]) + 1
                        elif st in ("failed", "broken"):
                            stats["failed"] = int(stats["failed"]) + 1
                        else:
                            stats["skipped"] = int(stats["skipped"]) + 1
                    stats["total"] = int(stats["passed"]) + int(stats["failed"]) + int(stats["skipped"])
                ts = entry.get("timestamp")
                if isinstance(ts, (int, float)) and ts > 0:
                    stats["updated"] = datetime.fromtimestamp(ts / 1000.0).strftime("%Y-%m-%d %H:%M")
            except Exception:
                pass
    meta = surface_dir / "meta.json"
    if meta.is_file():
        try:
            m = json.loads(meta.read_text(encoding="utf-8"))
            stats["env"] = m.get("env", "")
            if not stats["updated"]:
                stats["updated"] = m.get("updated", "")
        except Exception:
            pass
    if not stats["updated"]:
        latest = surface_dir / "latest"
        if latest.exists():
            stats["updated"] = datetime.fromtimestamp(latest.stat().st_mtime).strftime("%Y-%m-%d %H:%M")
    return stats


def rebuild_index(data_dir: Path) -> None:
    reports_dir = data_dir / "reports"
    if not reports_dir.is_dir():
        return

    projects: dict[str, list[dict[str, object]]] = {}
    for proj_dir in sorted(p for p in reports_dir.iterdir() if p.is_dir()):
        cards: list[dict[str, object]] = []
        for surf_dir in sorted(s for s in proj_dir.iterdir() if s.is_dir()):
            runs = sorted(
                (r for r in surf_dir.iterdir() if r.is_dir() and r.name.isdigit()),
                key=lambda p: p.stat().st_mtime,
                reverse=True,
            )
            if not runs:
                continue
            stats = _read_latest_stats(surf_dir)
            cards.append(
                {
                    "surface": surf_dir.name,
                    "latest_id": runs[0].name,
                    "recent_ids": [r.name for r in runs[:5]],
                    "stats": stats,
                }
            )
        if cards:
            projects[proj_dir.name] = cards

    now_str = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    sections: list[str] = []
    for proj_name, cards in projects.items():
        card_html: list[str] = []
        for c in cards:
            surf = str(c["surface"])
            st = c["stats"]  # type: ignore[assignment]
            passed = int(st["passed"])  # type: ignore[index]
            failed = int(st["failed"])  # type: ignore[index]
            skipped = int(st["skipped"])  # type: ignore[index]
            total = int(st["total"])  # type: ignore[index]
            env_lbl = str(st["env"])  # type: ignore[index]
            updated = str(st["updated"])  # type: ignore[index]
            status_cls = "ok" if (total > 0 and failed == 0) else ("fail" if failed > 0 else "neutral")
            badge_txt = f"{passed}/{total} PASS" if (total > 0 and failed == 0) else (f"{failed} FAIL · {passed}/{total}" if failed > 0 else "View Report")
            env_pill = f'<span class="pill env">{html.escape(env_lbl)}</span>' if env_lbl else ""
            recent_links = " · ".join(
                f'<a href="/reports/{html.escape(proj_name)}/{html.escape(surf)}/{html.escape(rid)}/">#{html.escape(rid)}</a>'
                for rid in c["recent_ids"]  # type: ignore[attr-defined]
            )
            card_html.append(
                f"""      <div class="card {status_cls}">
        <div class="card-head">
          <div class="title">{html.escape(surf)}</div>
          <div class="pills">{env_pill}<span class="pill {status_cls}">{html.escape(badge_txt)}</span></div>
        </div>
        <div class="meta">Updated: {html.escape(updated or '—')}{f' · Skipped: {skipped}' if skipped else ''}</div>
        <div class="actions">
          <a class="btn" href="/reports/{html.escape(proj_name)}/{html.escape(surf)}/latest/">Open Latest Allure →</a>
        </div>
        <div class="recent">Recent: {recent_links}</div>
      </div>"""
            )
        sections.append(
            f"""  <section>
    <h2>{html.escape(proj_name)}</h2>
    <div class="grid">
{chr(10).join(card_html)}
    </div>
  </section>"""
        )

    page_html = f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>QA Allure Report Hub</title>
  <style>
    :root {{ --bg:#0f172a; --card:#1e293b; --border:#334155; --text:#f8fafc; --muted:#94a3b8; --ok:#22c55e; --fail:#ef4444; --accent:#38bdf8; }}
    * {{ box-sizing:border-box; }}
    body {{ margin:0; font-family:system-ui,-apple-system,sans-serif; background:var(--bg); color:var(--text); padding:24px; }}
    header {{ max-width:1160px; margin:0 auto 24px; display:flex; justify-content:space-between; align-items:baseline; border-bottom:1px solid var(--border); padding-bottom:12px; }}
    h1 {{ margin:0; font-size:22px; letter-spacing:-.02em; }}
    .sub {{ color:var(--muted); font-size:13px; }}
    section {{ max-width:1160px; margin:0 auto 28px; }}
    h2 {{ font-size:15px; text-transform:uppercase; letter-spacing:.06em; color:var(--muted); margin:0 0 12px; }}
    .grid {{ display:grid; grid-template-columns:repeat(auto-fill,minmax(320px,1fr)); gap:14px; }}
    .card {{ background:var(--card); border:1px solid var(--border); border-radius:12px; padding:16px; border-left:4px solid var(--border); }}
    .card.ok {{ border-left-color:var(--ok); }}
    .card.fail {{ border-left-color:var(--fail); }}
    .card-head {{ display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:8px; }}
    .title {{ font-weight:600; font-size:15px; word-break:break-word; }}
    .pills {{ display:flex; gap:6px; flex-shrink:0; }}
    .pill {{ font-size:11px; font-weight:600; padding:2px 8px; border-radius:999px; background:#334155; }}
    .pill.ok {{ background:rgba(34,197,94,.18); color:#86efac; }}
    .pill.fail {{ background:rgba(239,68,68,.2); color:#fca5a5; }}
    .pill.env {{ background:rgba(56,189,248,.18); color:#7dd3fc; }}
    .meta {{ color:var(--muted); font-size:12px; margin-bottom:12px; }}
    .btn {{ display:inline-block; background:var(--accent); color:#0f172a; text-decoration:none; font-weight:600; font-size:13px; padding:7px 12px; border-radius:8px; }}
    .btn:hover {{ opacity:.9; }}
    .recent {{ margin-top:10px; font-size:12px; color:var(--muted); }}
    .recent a {{ color:#cbd5e1; text-decoration:none; }}
    .recent a:hover {{ text-decoration:underline; color:var(--accent); }}
  </style>
</head>
<body>
  <header>
    <h1>QA Allure Report Hub</h1>
    <div class="sub">Auto-updated · {html.escape(now_str)}</div>
  </header>
{chr(10).join(sections) if sections else '<section><p class="sub">No reports published yet.</p></section>'}
</body>
</html>
"""
    tmp_path = data_dir / "index.html.tmp"
    final_path = data_dir / "index.html"
    tmp_path.write_text(page_html, encoding="utf-8")
    os.replace(tmp_path, final_path)


def main() -> int:
    parser = argparse.ArgumentParser(description="Publish Allure 3 report and refresh QA Report Hub index.")
    parser.add_argument("--results", default="allure-results", help="Path to allure-results directory")
    parser.add_argument("--output", default="allure-report", help="Path to output allure-report directory")
    parser.add_argument("--surface", default="", help="Portal/module surface name (e.g. portal-gconnect, ui-chatbox)")
    parser.add_argument("--project", default=os.getenv("CI_PROJECT_NAME", "local"), help="Project name")
    parser.add_argument("--pipeline-id", default=os.getenv("CI_PIPELINE_ID", "local"), help="Pipeline ID")
    parser.add_argument("--data-dir", default=os.getenv("QA_TRIAGE_DATA_DIR", "/Users/Shared/qa-triage"), help="Shared reports root")
    parser.add_argument("--base-url", default="", help="Optional target base URL for environment badge")
    parser.add_argument("--keep", type=int, default=20, help="Number of historical runs to keep per surface")
    parser.add_argument("--rebuild-index-only", action="store_true", help="Only rebuild index.html")
    args = parser.parse_args()

    data_dir = Path(args.data_dir)
    lock_file = Path("/tmp/qa-allure-index.lock")

    if args.rebuild_index_only:
        with lock_file.open("w") as lf:
            fcntl.flock(lf, fcntl.LOCK_EX)
            rebuild_index(data_dir)
        print(f"Rebuilt {data_dir / 'index.html'}")
        return 0

    results_dir = Path(args.results)
    if not results_dir.is_dir():
        print(f"No allure-results directory at {results_dir}; skipping Allure publish.")
        return 0

    surface = args.surface.strip() or args.project
    origin = _detect_target_origin(args.base_url)
    env_label = _infer_env_label(origin)
    _write_metadata(results_dir, args.project, surface, origin, env_label)

    report_root = data_dir / "reports" / args.project / surface
    run_dir = report_root / str(args.pipeline_id)
    report_root.mkdir(parents=True, exist_ok=True)
    run_dir.mkdir(parents=True, exist_ok=True)

    output_dir = Path(args.output)
    allure_cmd = _find_allure_cmd(results_dir) + [
        "awesome",
        "--single-file",
        "--report-name",
        f"Allure · {surface} [{env_label}]",
        "--history-path",
        str(report_root / "history.jsonl"),
        "--output",
        str(output_dir),
        str(results_dir),
    ]
    res = subprocess.run(allure_cmd, check=False)
    if res.returncode != 0 or not output_dir.is_dir():
        print("Allure report generation skipped (non-fatal).")
        return 0

    with lock_file.open("w") as lf:
        fcntl.flock(lf, fcntl.LOCK_EX)
        shutil.copytree(output_dir, run_dir, dirs_exist_ok=True)
        latest_link = report_root / "latest"
        if latest_link.is_symlink() or latest_link.exists():
            latest_link.unlink()
        latest_link.symlink_to(run_dir)
        (report_root / "meta.json").write_text(
            json.dumps({"env": env_label, "target": origin, "updated": datetime.now().strftime("%Y-%m-%d %H:%M")}),
            encoding="utf-8",
        )
        numeric_runs = sorted(
            (d for d in report_root.iterdir() if d.is_dir() and d.name.isdigit()),
            key=lambda p: p.stat().st_mtime,
            reverse=True,
        )
        for stale in numeric_runs[args.keep :]:
            shutil.rmtree(stale, ignore_errors=True)
        rebuild_index(data_dir)

    print(f"Published Allure report -> {run_dir}")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(f"Allure publish warning (non-fatal): {exc}", file=sys.stderr)
        raise SystemExit(0)
