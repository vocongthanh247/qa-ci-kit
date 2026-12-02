# Changelog

All notable changes to `@ots/qa-plane-bridge` (`qa-plane-bridge`) are documented in this file.
Adheres to [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.4.0] - 2026-12-02

### Added
- **Separate Reporting Portal (`/reports/<project>/<portal>/<run_id>/`) in `startTriageServer` (`src/triage.ts`)**: Serves per-portal Allure HTML reports directly from `$QA_TRIAGE_REPORTS_DIR` (or `<storeDir>/reports`) on the shared Hub port with path-traversal protection.

## [1.3.0] - 2026-12-02

### Added
- **Failure breakdown in CI notifications (`scripts/notify_telegram.py`)**: GitLab failure messages now separate root causes (security gate, source standards, build/dependency, test-environment config, test cases, runner/target infra) per job, including downstream child pipelines, plus test totals and links to the GitLab Test report and job artifacts. Best-effort: any API error falls back to the plain message.

## [1.2.0] - 2026-12-02

### Security
- **Mandatory CI Secret Scanning Gate (`ci/security.gitlab-ci.yml` + `.gitleaks.toml`)**:
  - Added blocking `secret-scan` job (`zricethezav/gitleaks:v8.24.0`, `allow_failure: false`, `--redact`) on both GitLab CI and GitHub Actions (gating `npm-publish` and `deploy-macmini`), plus optional early local `gitleaks` staged scanning in `.githooks/pre-commit`.

## [1.1.1] - 2026-12-02

### Added
- **GitLab CI/CD + Automated Mac Mini Runner Deployment**:
  - Configured GitLab CI (`validate` -> `deploy` -> `notify`) for `qc-quality-control/qa-plane-bridge`.
  - Added `deploy-macmini` job (`tags: [macmini]`) that automatically builds, verifies, syncs `/Users/Shared/qa-plane-bridge`, and gracefully restarts `com.ots.qa-triage-hub` (`launchd`) on `develop` and `v*` tag pushes.
  - Added unified Telegram CI notification (`scripts/notify_telegram.py`) on both GitLab CI and GitHub Actions.
- **`CHANGELOG.md` & SemVer Governance**: Added `CHANGELOG.md` and synchronized `.agents/rules/ai-coding-standard.md`.

## [1.1.0] - 2026-12-02

### Added
- **6-Dimension Coverage & Cross-Screen Relational Mapping Policy (`src/orchestrator.ts`)**: `qa_get_task_context` now injects mandatory 6-dimension coverage and 5 Cross-Screen / Cross-Module (`Source A <-> Consumer B`) relational checks into every task context.
- **4-Layer Anti-Scratch & Anti-Leak Guard**: Added `scripts/check_hygiene.py`, `.githooks/pre-commit`, and CI hygiene gate; sanitized all internal project codenames from examples and tests.

## [1.0.0] - 2026-11-29

### Added
- Initial MCP Server (10 Plane & QA Triage tools), CLI (`qa-plane`), JUnit XML & Playwright JSON redacted parsers, persistent Bug Triage Hub (`[x]` Logged memory + Fixed Candidate detection), and Mac Mini `launchd` service installer.
