# Repository AI Instructions (`qa-ci-kit`)

- Follow `.agents/rules/ai-coding-standard.md` and `.agents/rules/no-hardcode-config.md`.
- Keep this repository 100% product-neutral and zero-dependency (Python 3 stdlib + POSIX shell): never hardcode project names, URLs, tokens, or chat IDs.
- **Single Source of Truth for Shared CI**: All consumer repositories (`api-*`, `ui-*`, `mobile-*`) include `/ci/security.gitlab-ci.yml` and `/ci/notify.gitlab-ci.yml` and invoke `/Users/Shared/qa-ci-kit/scripts/publish_allure.py` instead of duplicating CI scripts.
- **Internal GitLab Only (No GitHub)**: `qa-ci-kit` is hosted exclusively on internal GitLab (`10.0.0.40/qc-quality-control/qa-ci-kit`). Never add a GitHub remote or push this repository to GitHub.
- Run `python3 scripts/check_hygiene.py && python3 -m py_compile scripts/*.py` before committing.
