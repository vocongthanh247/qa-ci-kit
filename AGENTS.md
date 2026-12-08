# Repository AI Instructions (`qa-ci-kit`)

- Follow `.agents/rules/ai-coding-standard.md` and `.agents/rules/no-hardcode-config.md`.
- Keep this repository 100% product-neutral and zero-dependency (Python 3 stdlib + POSIX shell): never hardcode project names, internal IPs, URLs, tokens, or chat IDs.
- **Single Source of Truth for Shared CI**: All consumer repositories (`api-*`, `ui-*`, `mobile-*`) include `/ci/security.gitlab-ci.yml` and `/ci/notify.gitlab-ci.yml` and invoke `publish_allure.py` / `notify_telegram.py` from `qa-ci-kit` instead of duplicating CI scripts.
- All runtime configuration (Telegram bot/chat/topics, `QA_REPORT_PUBLIC_URL`, `QA_REPORT_DATA_DIR`, `QA_REPORT_PORT`, `QA_CI_KIT_DIR`) must come from CI/environment variables.
- Run `python3 scripts/check_hygiene.py && python3 -m py_compile scripts/*.py` before committing.
