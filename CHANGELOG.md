# Changelog

All notable changes to `qa-ci-kit` are documented in this file.
Adheres to [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.5.0] - 2026-12-13

### Added
- `scripts/ci_policy.py`: Hardware-aware intra-layer concurrency resolver (`--concurrency api|web|mobile`) honoring explicit env overrides.
- `scripts/preflight_check.py`: Fail-fast target reachability check (`--url`) and free-tier cloud mock warm-up (`--warmup-url`) emitting `[PREFLIGHT_FAILED]` on outage.
- `tests/test_notify_telegram.py` & `tests/test_preflight_check.py`: Unit test coverage for all 6 Telegram failure categories and preflight probes.

### Fixed
- `scripts/notify_telegram.py`: Prevent Maven test failures (`Tests run: ... BUILD FAILURE`) from being misclassified as `build` errors; classify `[PREFLIGHT_FAILED]` cleanly as `infra`.

## [1.4.1] - 2026-12-10

### Changed
- **Updated AI Rules & Skills**:
  - `ai-coding-standard.md` & `run-and-triage/SKILL.md`: Synced **Sequential Cross-Layer Execution & Worker Isolation** rule (execute API and UI suites sequentially on shared environments; scale workers only within a single suite/layer).
