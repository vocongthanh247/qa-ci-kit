# QA CI Kit (`qa-ci-kit`)

Single Source of Truth cho hạ tầng CI/CD dùng chung giữa mọi repo Automation (API, Web UI, Mobile) trên GitLab CI và GitHub Actions.

## Thành phần chính
- `.github/workflows/reusable-security.yml`: Reusable Workflow (`workflow_call`) dùng chung cho mọi repo GitHub Actions (chặn `.env`/`*.db`/`.wrangler` + Gitleaks).
- `.github/workflows/reusable-sast.yml`: Reusable Workflow (opt-in cho **repo sản phẩm**, không gọi cho repo test thuần) chạy **Semgrep SAST** + **Trivy `fs` SCA/IaC**.
- `.github/workflows/reusable-perf.yml`: Reusable Workflow (`workflow_call`) chạy Grafana k6 bằng Docker, xuất `k6-summary.json` (exit code `99` fail khi vi phạm threshold).
- `.github/workflows/reusable-dast.yml`: Reusable Workflow (`workflow_call`) chạy OWASP ZAP `zap-api-scan.py` theo OpenAPI spec, hỗ trợ `rules.tsv` và tiêm auth runtime (`ZAP_AUTH_HEADER*`).
- `.github/workflows/ci.yml`: GitHub Actions CI gồm Gitleaks `secret-scan`, `check_hygiene.py`, `py_compile`, và Telegram notify.
- `ci/security.gitlab-ci.yml`: Cổng quét secret bắt buộc (Gitleaks diff scan) cho GitLab CI.
- `ci/sast.gitlab-ci.yml`: Template `.qa-sast-semgrep` & `.qa-sca-trivy` cho GitLab CI (opt-in cho repo sản phẩm).
- `ci/perf.gitlab-ci.yml`: Template `.qa-perf-k6` cho GitLab CI (yêu cầu `PERF_SCRIPT`, `PERF_TARGET_URL`).
- `ci/dast.gitlab-ci.yml`: Template `.qa-dast-zap` cho GitLab CI (yêu cầu `DAST_OPENAPI_SPEC`, `DAST_TARGET_URL`).
- `ci/notify.gitlab-ci.yml`: Job `telegram-notify` dùng chung (tự đảm bảo Allure server đang chạy + định tuyến topic Telegram theo `TELEGRAM_THREAD_<PORTAL>`).
- `scripts/notify_telegram.py`: Phân loại lỗi CI vs Test Report, tách `@known-bug`, gắn link Allure Report & Job Log.
- `scripts/publish_allure.py`: Tự sinh `environment.properties` (whitelist an toàn), `categories.json` (Java + Playwright), xuất Allure 3 single-file kèm `history.jsonl`, và tự dựng trang chủ tĩnh `index.html`.
- `scripts/ensure-allure-server.sh`: Watchdog giữ static server Allure (Python `http.server`, mặc định port `8090`, tuỳ biến qua `QA_REPORT_PORT`).
- `scripts/check_hygiene.py`: Kiểm tra chuẩn chống hardcode & file rác.

## Tích hợp từ Consumer Repo (GitLab CI)
```yaml
include:
  - project: '<group>/qa-ci-kit'
    ref: 'main'
    file:
      - '/ci/security.gitlab-ci.yml'
      - '/ci/notify.gitlab-ci.yml'
```

Trong `after_script` của job verify:
```bash
python3 "${QA_CI_KIT_DIR:-/Users/Shared/qa-ci-kit}/scripts/publish_allure.py" \
  --results allure-results --output allure-report --surface <surface>
```
