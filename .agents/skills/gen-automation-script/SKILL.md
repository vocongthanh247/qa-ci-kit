---
name: gen-automation-script
description: >-
  Generate or extend automated API (Java framework-api), Web (@ots/playwright-core-ts / Java),
  and Mobile (@ots/playwright-mobile-ts / Appium) test scripts with English code and mandatory
  Vietnamese step narratives. Use when authoring, refactoring, or expanding E2E / API suites.
---

# Automation Script Generation Standard (API, Web & Mobile)

## 1. Single Runner Entrypoint, Fail-Fast Config & Anti-Scratch Guard
- **Web / Mobile TypeScript**:
  - Import `{ test, expect }` in `.spec.ts` files exclusively from the consumer's root `fixtures.ts` (extending `@ots/playwright-core-ts` or `@ots/playwright-mobile-ts`) — **never** value-import directly from `@playwright/test` or `@mobilewright/test`.
  - Use `createPage(MyPage)` / `createScreen(MyScreen)`, `createApiFixture({ apiURL, origin, timeout: 60_000 })` + `BaseApiClient` for API seeding/cleanup, and `pollUntil(...)` for async waits.
  - Resolve config via `requireEnv('KEY')` fail-fast — never write environment/secret fallbacks (`process.env.URL || 'https://...'`) or create temporary/scratch scripts inside the repository.
- **API / Web / Mobile Java**:
  - Extend `BaseProjectApiTest` (`BaseApiTest`), `BaseWebTest`, or `BaseMobileTest`; resolve config via `ConsumerConfig.require(...)`; use `BoundedPoller.pollUntil(...)` instead of `Thread.sleep`; and track created IDs via `resources().register(...)`.

## 2. Strict Language Split: English Executable Code + Vietnamese QC Narrative (MANDATORY)
- **Write in English (100% of executable code)**: All class, method, variable, DTO, constant, and logical locator names, plus thrown `Error`/`AssertionError` messages, runtime logs, filenames, and Conventional Commit messages.
- **Write in Vietnamese (100% of QC-facing test metadata & step comments)**:
  1. **File-Level Spec / Test Class Docblock (`/** ... */`)**: Must be written in Vietnamese documenting: (a) feature/endpoint scope, (b) `DỮ LIỆU — ...` (test data creation & cleanup strategy), and (c) `BUG SẢN PHẨM ĐANG GIỮ ĐỎ` (known product bugs intentionally kept RED, if any).
  2. **Suite & Test Titles (`test.describe`, `test`, `@Test(description = "...")`)**: Must be written in Vietnamese, prefixed with the case ID / AC code followed by a space (`<CASE_ID> ...`, e.g. `TC1.1 Tạo bản ghi mới hợp lệ @high`, `AC-01: ...`) so `--grep "TC1\.1 "` matches exact cases without colliding with `TC1.10`.
  3. **Reporter Step Wrappers (`this.step(...)` / `step(...)`)**: Every public action method on `BasePage`, `BaseComponent`, `BaseScreen`, and `BaseMobileComponent` MUST wrap its body in `await this.step('<mô tả hành động tiếng Việt>', async () => { ... })` (never interpolate passwords/tokens into step titles).
  4. **Inline Vietnamese Step Comments Inside EVERY Test Body**: Every logical step inside **every** `test(...)` (TS) or `@Test` (Java API/Web/Mobile) MUST have a Vietnamese step comment immediately above it:
     ```ts
     // step 1 — "Mở hộp thoại Thêm người dùng và điền thông tin tài khoản kiểm thử"
     ```

## 3. UI Object Reuse, `Verb + Object` Mapping & Gap Markers
- **Reuse Before Creating & Separate Page vs Spec Assertions**:
  - Inspect existing `Page`/`Screen`/`Tab` and shared `Component` classes by **real UI element** before adding a locator or method (overlays/modals without a standalone URL must extend `BaseComponent` / `BaseMobileComponent` — never fake a `path` on `BasePage`).
  - Name methods after **business intent** (`openAddUserModal`, `searchByKeyword`), never mechanics (`clickAddBtn`). Keep screen-invariant checks (`waitUntilLoaded`) in Page/Component; keep scenario-specific value assertions directly in the spec/test.
- **Map Actions by `Verb + UI Object` (Never by Verb Alone)**:
  - **"Kiểm tra / Xác nhận" (Inspection) MUST NEVER Mutate State**: *"Kiểm tra button X clickable"* translates to `expect(btn).toBeVisible()` + `expect(btn).toBeEnabled()`, **never** `click()`.
  - **Mobilewright `toBeDisabled()` Guard**: Always assert `await expect(locator).toBeVisible()` immediately before `await expect(locator).toBeDisabled()` (Mobilewright passes `toBeDisabled()` when an element is missing from the UI tree!).
  - **Custom Dropdowns (AntD/MUI/Radix)**: Use **2 clicks** (open trigger -> click option), never `selectOption()` unless `<select>` is native. **Checkbox/Radio**: Use idempotent `check()` / `uncheck()`, never `click()`.
- **Standard Grep-able Gap Markers**:
  - Keep `LOCATOR-TBD` and `TESTID-ĐỀ-NGHỊ` tests **enabled** so they fail loudly (collect proposed IDs in `docs/testid-requests/<module>.md`); use `test.skip(true, 'DATA-TBD: ...')` without inventing fake `.env` variable names; use `test.fixme(true, 'ENDPOINT-TBD: ...')` for unverified mock routes.

## 4. Record Isolation, Real Click Navigation & Cross-Screen Mapping (`A ↔ B`)
- **API-Assisted Seeding & Teardown**: Update / Lock / Reset / Delete tests MUST create their own uniquely named record (`humanLabel + unique()`) **before `step 1`** (via API whenever an API exists) and clean it up idempotently in `finally`. **Never** target `"firstRow"` / `nth(0)` or administrator accounts. Wrap shared-config/account mutations in `test.describe.configure({ mode: 'serial' })` with restoration in `finally`.
- **In-App Click Navigation & Cross-Screen Mapping**: Only the initial entry uses `open()`/`goto()`; all subsequent navigation clicks real `Sidebar`/`Tab`/`Menu`/`Button` controls. Whenever Screen/API B consumes master data, roles/scopes, or settings from Screen/API A, automate 1-to-1 `Set` equality (`expect(new Set(optionsOnB)).toEqual(new Set(activeItemsOnA))`), `Inactive/Deleted + 409 IN_USE` gating, RBAC/direction subsetting, live config effect, and KPI/Audit Log reconciliation.
- **Mandatory Pre-Run Static Gate**: Run `npm run typecheck` (`tsc --noEmit && npm run check:standards`) for TypeScript or `./mvnw test-compile` + `python3 scripts/check_hygiene.py` for Java before executing tests.
