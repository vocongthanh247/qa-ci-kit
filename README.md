# QA CI Kit (`qa-ci-kit`)

Single Source of Truth cho hạ tầng CI/CD dùng chung giữa mọi repo Automation (API, Web UI, Mobile) trên GitLab nội bộ và Mac Mini Runner.

## Thành phần chính
- `ci/security.gitlab-ci.yml`: Cổng quét secret bắt buộc (Gitleaks diff scan).
- `ci/notify.gitlab-ci.yml`: Job `telegram-notify` dùng chung (tự đảm bảo Allure server đang chạy + định tuyến topic Telegram theo `TELEGRAM_THREAD_<PORTAL>`).
- `scripts/notify_telegram.py`: Phân loại lỗi CI vs Test Report, tách `@known-bug`, gắn link Allure Report & Job Log.
- `scripts/publish_allure.py`: Tự sinh `environment.properties` (whitelist an toàn), `categories.json` (Java + Playwright), xuất Allure 3 single-file kèm `history.jsonl`, và tự dựng trang chủ `http://<macmini>:8090/`.
- `scripts/ensure-allure-server.sh`: Watchdog giữ static server Allure (Python `http.server` trên port `8090`).
- `scripts/check_hygiene.py`: Kiểm tra chuẩn chống hardcode & file rác.

## Tích hợp từ Consumer Repo
```yaml
include:
  - project: 'qc-quality-control/qa-ci-kit'
    ref: 'main'
    file:
      - '/ci/security.gitlab-ci.yml'
      - '/ci/notify.gitlab-ci.yml'
```

Trong `after_script` của job verify:
```bash
python3 /Users/Shared/qa-ci-kit/scripts/publish_allure.py --results allure-results --output allure-report --surface <surface>
```
