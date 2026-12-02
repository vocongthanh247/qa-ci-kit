# qa-plane-bridge

**AI-agnostic MCP Server + CI/CD CLI + Bug Triage Hub** kết nối **Plane** với toàn bộ hệ sinh thái kiểm thử đa bề mặt (**API**, **Web UI**, **Mobile App**) theo mô hình **Config-Driven** và **Human-in-the-Loop**.

- Dùng chung **1 lõi TypeScript (Node 22)** cho mọi AI IDE/CLI hỗ trợ chuẩn mở **MCP** (**Antigravity**, **Claude Code**, **Cursor**, **Codex**, **Windsurf**, **Gemini CLI**) và **GitLab CI / GitHub Actions** trên **Mac Mini Runner**.
- **1 nơi cấu hình duy nhất** (`.plane-automation.json`): đổi trạng thái `readyForQaState` (`"Deploy QC"` -> `"Deploy STG"`), `moduleRouting`, `flows` (`seedRef`) chỉ sửa đúng 1 file.
- **Bug Triage Hub có trí nhớ `[x] Đã log`:** tách rõ **🆕 Lỗi mới** khỏi **☑️ Đã log `[x]`** (không tốn công rà lại), tự gắn cờ **✨ Fixed Candidate** khi bug cũ chạy pass lại, hỗ trợ chạy nền 24/7 trên Mac Mini (`launchd`) kèm bảo vệ ghi `QA_TRIAGE_SECRET`.
- **Bảo mật & chống xanh giả:** tự động **redact** token/password/credential URI trước khi gửi ra ngoài, áp dụng luật **Cross-System E2E**, **Non-Automatable Escalation**, và **Anti-Loop / Ask-Human**.

---

## 1. Cài đặt & Kiểm chứng

```bash
npm ci
npm run check   # typecheck + lint + build + unit/integration tests
```

---

## 2. Cấu hình 1 file `.plane-automation.json` trong repo dự án

Sao chép mẫu [examples/plane-automation.example.json](examples/plane-automation.example.json) vào thư mục gốc repo dự án thành `.plane-automation.json`:
- `plane.readyForQaState`: trạng thái sẵn sàng QA (mặc định `"Deploy QC"`, đổi 1 dòng khi sang `"Deploy STG"`).
- `plane.moduleRouting` & `plane.labelRouting`: tự định tuyến Work Item sang đúng surface (`api` / `web` / `mobile`).
- `plane.autoCreateBugs`: mặc định `false` (QC duyệt qua Bug Triage Hub rồi log tay lên Plane, tránh rác board).
- `flows`: bản đồ luồng nghiệp vụ liên hệ thống trỏ thẳng tới file code thật (`seedRef`) để chống Doc Drift.
- `triage`: đường dẫn `triage-store.json`, `index.html` và `publicUrl` (có thể ghi đè bằng `QA_TRIAGE_STORE_PATH`).

---

## 3. Gắn MCP Server vào bất kỳ AI nào

Cấu hình chuẩn chung cho **Antigravity, Claude Code, Cursor, Codex, Windsurf**:

```json
{
  "mcpServers": {
    "qa-plane-bridge": {
      "command": "node",
      "args": ["/absolute/path/to/qa-plane-bridge/dist/mcp.js"],
      "env": {
        "PLANE_BASE_URL": "https://plane.example.invalid",
        "PLANE_API_KEY": "REPLACE_ME_IN_LOCAL_ENV",
        "QA_TRIAGE_STORE_PATH": "/Users/Shared/qa-triage/triage-store.json"
      }
    }
  }
}
```

### 10 MCP Tools dùng chung cho mọi AI
1. `qa_list_ready_for_qa(module?, configPath?)` — Lấy danh sách task đang ở trạng thái `readyForQaState` (ví dụ `"Deploy QC"`).
2. `qa_project_overview(configPath?)` — Chế độ **chỉ đọc**: liệt kê `states`, `cycles`, `modules` và thống kê task theo state/priority.
3. `qa_list_workitems(filter)` — Lọc Work Item chuẩn Plane theo `state`, `stateGroup`, `priority`, `label`, `cycle`, `module`, `search`, `pql`, `orderBy`, `limit`.
4. `qa_get_task_context(workItemId, configPath?)` — Đọc Work Item + tự resolve `modules` + định tuyến surface + kiểm tra `flows.seedRef` + trả kèm policy **Cross-System E2E / Non-Automatable / Anti-Loop**.
5. `qa_update_workitem_state(workItemId, state, configPath?)` — Chuyển trạng thái Work Item theo tên state hoặc UUID.
6. `qa_verify_surface(surfaceKey, configPath?)` — Chạy `verifyCmd` (compile/lint/typecheck) trong đúng thư mục surface.
7. `qa_parse_report(surfaceKey, reportPath?, configPath?)` — Parse báo cáo JUnit XML hoặc Playwright JSON sang JSON chuẩn đã redact.
8. `qa_triage_ingest(surfaces, options)` — Nhập kết quả vào Bug Triage Hub (tách **New** vs **`[x]` Logged** + **Fixed Candidate**), sinh `bug-triage/index.html` và gửi Telegram nếu bật.
9. `qa_mark_triage_bug(fingerprint, status, planeBugId?, note?)` — Đánh dấu `[x] logged`, `ignored`, `resolved`, hoặc `new` trong `triage-store.json`.
10. `qa_sync_plane(workItemId, surfaces, options)` — Tuỳ chọn đăng comment tổng hợp, gắn link CI, chuyển trạng thái, dedupe bug và ghi `work_log` lên Plane.

---

## 4. Triển khai trên Mac Mini Runner + GitLab CI

### A. Chạy Bug Triage Hub nền 24/7 trên Mac Mini (`launchd`)
```bash
# Cài dịch vụ nền (tự bật khi reboot, tự restart khi crash, bảo vệ thao tác ghi bằng QA_TRIAGE_SECRET)
QA_TRIAGE_SECRET="your-pin" \
QA_TRIAGE_STORE_PATH="/Users/Shared/qa-triage/triage-store.json" \
bash deploy/mac-mini/install-launchd.sh /path/to/.plane-automation.json

# Gỡ dịch vụ khi cần
bash deploy/mac-mini/install-launchd.sh --uninstall
```
Mở trình duyệt tại `http://<MAC_MINI_IP>:8090` để xem lỗi mới, bấm **Copy Bug for Plane** và tick **`✓ Mark [x] Logged`**.

### B. Tích hợp GitLab CI (Merge Request + Nightly Schedule + Retest Tag)
Xem mẫu đầy đủ tại [examples/gitlab-ci-mac-mini.yml](examples/gitlab-ci-mac-mini.yml). Bản thân repository `qa-plane-bridge` trên GitLab (`qc-quality-control/qa-plane-bridge`) cũng đã cấu hình sẵn job `deploy-macmini` (`tags: [macmini]`) để tự động đồng bộ `/Users/Shared/qa-plane-bridge`, khởi động lại dịch vụ nền `launchd` và gửi thông báo Telegram khi có cập nhật trên nhánh `develop` hoặc tag `vX.Y.Z`.

```bash
# Gom kết quả đa bề mặt vào Bug Triage Hub và bắn 1 tin Telegram duy nhất
qa-plane triage \
  --surface api-suite \
  --surface web-gconnect \
  --work-item AUTO-123 \
  --notify-telegram \
  --pipeline-url "$CI_PIPELINE_URL" \
  --commit "$CI_COMMIT_SHA" \
  --branch "$CI_COMMIT_REF_NAME"
```

---

## 5. Quy trình thực tế khi giao AI làm 1 task (Cả API + UI Automation)

Chỉ cần nhắn cho bất kỳ AI nào (Antigravity, Claude Code, Cursor, Codex):
> *"Làm automation cả API và UI cho task `AUTO-123` theo `qa_get_task_context`."*

1. **Lấy ngữ cảnh & định tuyến (`qa_get_task_context`):** AI đọc AC + **Module** của task trên Plane -> `moduleRouting` tự trả về đồng thời cả surface API và UI (ví dụ `api-suite` + `web-gconnect` hoặc `mobile-cbcs`) kèm file rule bắt buộc và `flows.seedRef`.
   - Nếu AC viết ngắn không rõ nguồn sinh dữ liệu: AI tra `flows.seedRef` -> tìm tối đa 1 lượt -> vẫn chưa rõ thì **dừng hỏi QC ngay** (cấm loop tìm kiếm hoặc tự bịa endpoint).
2. **Chia trách nhiệm API trước -> UI sau (không viết lặp):**
   - **API (`api-suite`):** phủ ma trận Happy path, Validation/Boundary, Auth/RBAC (`401`/`403`), DB persistence, chuỗi liên thông `A -> B -> C`, và cung cấp helper seed/cleanup.
   - **UI (`web-*` / `mobile-*`):** áp dụng **Mẫu Hybrid (`A [API] -> B [UI] -> A [API]`)** — dùng API seed/trigger dữ liệu đầu vào -> kiểm chứng giao diện & List ↔ Detail trên UI -> verify đồng bộ ngược và dọn dữ liệu qua API.
   - **Case không thể auto:** tách riêng và gắn nhãn `MANUAL_ONLY` / `NEEDS_TESTABILITY_HOOK` / `BLOCKED_BY_SPEC` (cấm fake pass hoặc bỏ sót im lặng).
3. **Tự kiểm chứng (`qa_verify_surface`):** chạy compile/lint/typecheck cho từng surface -> pass 0 lỗi mới bàn giao.
4. **Review, mở MR & Triage trên Mac Mini:** Bạn review -> tạo Merge Request -> **Mac Mini Runner** chạy suite -> gom vào **Bug Triage Hub** (tách **🆕 New** vs **☑️ Already logged `[x]`**) và bắn 1 tin Telegram -> bạn duyệt bug, tự kéo **Done** và **Log Work** trên Plane.
