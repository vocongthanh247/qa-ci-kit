---
name: run-and-triage
description: >-
  Execute automated test suites, classify failures from real DOM snapshots, redacted mobile view
  trees, or API traces without weakening assertions, verify zero leftover test data, and sync
  results to Bug Triage Hub / Plane. Use when running tests, debugging red cases, or reporting QC status.
---

# Test Execution, Root-Cause Triage & Bug Triage Hub Sync

## Step 1 — Pre-Flight Compile Gate & Runner Execution Discipline
- **Run Static Gates First**: Always run `npm run typecheck` (TS) or `./mvnw -B -ntp test-compile` (Java) + `python3 scripts/check_hygiene.py` first; stop immediately if compilation or hygiene fails.
- **Sequential Cross-Layer Execution (No API + UI Parallel Collision)**: Never launch API and UI test suites in parallel against the same shared environment (`dev`/`qc`/`staging`). Always finish the API suite before starting the UI suite; only split workers *within* one suite/layer at a time.
- **Web / Mobile TypeScript Execution Rules**:
  - **Trailing-Space Case-ID `--grep`**: Always escape dots AND include a trailing space after the case ID (`--grep "<CASE_ID> "`, e.g. `--grep "TC2\.1 "`) so `TC2.1` never substring-matches `TC2.10` or `TC2.13`.
  - **Preserve HTML & JSON Reports**: Never pass bare `--reporter=list` on real runs (which overwrites config reporters and leaves stale `playwright-report/` on disk); keep config reporters or pass `--reporter=list,html` (and pass `--reporter=list` when running `--list`).
  - **Let Project Dependencies Resolve**: Do not pin `--project=chromium` blindly on mixed runs so Playwright resolves `setup` and routes `@guest` specs to the clean guest project automatically.
  - **Single-Line `setup` Failure Report**: If `1 failed (setup) · N skipped` occurs, report in **1 concise line** that `setup` (authentication) failed so 0 specs ran — never list N skipped specs as individual test failures. Run **1 honest pass** (never re-run repeatedly to cherry-pick a flaky green).
- **API / Mobile Java**: Run `./mvnw -B -ntp test` (generating Surefire XML and redacted `target/api-traces/*.json` containing Vietnamese `steps` + HTTP `exchanges`).

## Step 2 — Inspect Real Failure Evidence & Classify into Exact Buckets
Read `test-results/<test>/error-context.md` (Web), `view-tree-redacted.json` (Mobile), or `target/api-traces/*.json` (API). Use only the 4 standard status tokens (`passed` · `failed` · `skip` · `not run`) separated from the root-cause bucket:
1. **Marker / Infrastructure Buckets**:
   - `LOCATOR-TBD` (awaiting live DOM/UI tree selector resolution).
   - `TESTID-ĐỀ-NGHỊ` (awaiting Dev `data-testid` attachment per `docs/testid-requests/<module>.md`).
   - `DATA-TBD` (`skip` awaiting `.env` credentials/state or external OTP/mail hook).
   - `ENDPOINT-TBD` (intentional `fixme` awaiting route verification).
   - **Infrastructure / Device Environment** (`ECONNREFUSED`, `502`, locked phone screen, offline device, broken lab tunnel).
2. **Unmarked Failures (`INVESTIGATE`) — Distinguish Strictly**:
   - **Test-Side Defect (Fix Allowed & Required in Page/Screen/Client)**: Wrong real DOM role (e.g., Ant Design `Popconfirm` uses `role="tooltip"` instead of `role="dialog"`), missing CSRF `Origin`/`Referer` header, duplicate sample `sha256` payload, or 0-based vs 1-based pagination mismatch.
   - **Real Product Bug (NEVER Weaken Assertions)**: When UI/API returns wrong status/error code, leaks out-of-scope RBAC data, mismatches `List ↔ Detail`, or hangs modal state — **never** relax expected values, wrap assertions in `if (isVisible)` / `try-catch`, or add `test.skip` to force green. Keep the assertion **RED** and document the exact case ID + root cause under `BUG SẢN PHẨM ĐANG GIỮ ĐỎ` in the Vietnamese file-level docblock.

## Step 3 — Verify Zero Leftover Environment Test Data
- Query the API or UI list after execution to confirm **0 leftover test-created records** (`qc_ui*`, `QC_UI_*`, temporary uploaded files) remain in the target environment.

## Step 4 — Sync to Bug Triage Hub & Report Split Summary in Vietnamese
1. Ingest test results into Bug Triage Hub:
   ```bash
   npx qa-plane triage --surface <surface-key> --config <path-to-.plane-automation.json>
   ```
2. Present a concise **Vietnamese** report to QC/Dev split into 3 clear sections:
   - **Passed (`passed` / total executed)**.
   - **Confirmed Product Bugs Kept RED** (`Expected` per spec vs `Actual` observed + artifact path).
   - **Blocked / Non-Automatable Gaps** (`MANUAL_ONLY` / `NEEDS_TESTABILITY_HOOK` / `BLOCKED_BY_SPEC`, split by `Critical` vs `Non-Critical`).
