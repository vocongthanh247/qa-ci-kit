---
name: explore-module
description: >-
  Explore live UI screens/DOM, mobile UI trees, and API contracts to design a complete 6-dimension
  A-Z test matrix (including Screen/Module A <-> B data mapping) before writing automation code.
  Use when starting a new module, screen, endpoint, or Plane work item.
---

# Module Exploration & A–Z Test Matrix Design

Never guess `data-testid` attributes, UI labels, or API payloads from prose, and never stop at superficial smoke coverage.

## Step 1 — Load Plane Work Item & Project Context
1. When given any Plane work item identifier (`<PROJECT_KEY>-<NUMBER>` matching `plane.projectIdentifier` in `.plane-automation.json`, or a Plane issue URL/UUID), call `qa_get_task_context` (`qa-plane-bridge`) to retrieve:
   - Acceptance criteria, `matchedSurfaces`, `availableConfigKeys`, and `businessFlows.seedRef`.
2. **Upstream Context Anti-Loop Rule**: If the AC is brief and omits where upstream data originates:
   - Read the exact `seedRef` file in `.plane-automation.json` + perform at most **1 bounded search** in `workflows/` and Plane `parent/relations`.
   - If a core happy-path dependency is still missing (`severity: critical`): call `qa_record_gap` and **STOP immediately to ask the user** (max 3 concise questions). Never fabricate endpoints.

## Step 2 — Inspect Live DOM, Mobile View Tree & Real API Contracts
- **Web**: Inspect the live application or DOM snapshot (`error-context.md` / DevTools) across all tabs, Create/Edit/Delete modals, filters, KPI cards, and row action menus (`...`, Ant Design `Popconfirm` with `role="tooltip"`).
- **Mobile**: Run `npx mobilewright inspect` or inspect `view-tree-redacted.json` on Android/iOS.
- **API**: Verify domain client/controller routes, 0-based vs 1-based pagination (`page=0` vs `page=1`), CSRF `Origin`/`Referer` header requirements on mutating verbs, deduplication rules (e.g., file `sha256`), and separate `Request` vs `Response` DTO shapes from real responses.

## Step 3 — Resolve Locators via the 4-Tier Ladder & `data-testid` Contract
1. **Tier 1**: Stable `data-testid` / `accessibilityId`.
2. **Tier 2**: Layout-independent ARIA role / label (`getByRole`, `getByLabel`, `getByPlaceholder`).
3. **Tier 3**: Stable semantic attribute (`id`, `name`, `href`).
4. **Tier 4 (Valid Fallback — Mandatory Vietnamese Justification Comment)**: Visible text or structural CSS/XPath — allowed ONLY when tiers 1–3 do not exist, and MUST include a **Vietnamese comment** explaining why tiers 1–3 could not be used. **Strictly prohibited**: anchoring locators on a specific user's personal email or name.
- When proposing missing test IDs to Dev in `docs/testid-requests/<module>.md` (`TESTID-ĐỀ-NGHỊ`), use `<module>-<field-or-action>-<element-type>[-<qualifier>]` on the real interactive element — **except** in the 4 forbidden inference cases (keep `LOCATOR-TBD`): (1) repeated items needing runtime `<id>/<index>`, (2) element types outside the standard suffix table, (3) 3rd-party screens outside Dev's codebase (SSO/IdP), (4) screens without a declared `<module>` prefix.

## Step 4 — Build the Complete 6-Dimension Matrix & Cross-Screen Mapping Graph
Trace both **Upstream (which screens/APIs feed data into this module)** and **Downstream (which screens/APIs consume data from this module)** and cover all **6 mandatory dimensions** (tagging any unconfirmed `inferred` assumption as `ASSUMPTION` for QC review):
1. **Happy Path**: All primary flows, tabs, KPI cards, search, filters, sorting, pagination, and refresh.
2. **Validation & Boundary**: Empty, whitespace-only, malformed, max-length, duplicate code/name, and invalid state transitions.
3. **Auth & RBAC Negative**: Unauthenticated (`401`), unauthorized (`403` + exact `errorCode`), and role-based menu/button visibility & denial.
4. **Before – Action – After & `List ↔ Detail` Consistency + Cleanup**: Create uniquely named test-owned record before `step 1` -> mutate -> re-read to verify 100% `List ↔ Detail` match -> clean up idempotently in `finally` / `ResourceLedger`.
5. **Cross-Screen / Cross-Module Data Mapping (`Source A ↔ Consumer B`)**:
   - **1-to-1 `Set` Equality**: Dropdowns/filters/scopes on B match 1-to-1 against active records on A (never just `count > 0`).
   - **Lifecycle & `409 IN_USE` Gating**: Active on A appears on B; Inactive/Locked/Deleted on A hides or blocks on B; deleting an in-use record on A enforces `409 IN_USE`.
   - **Direction & RBAC Subsetting**: B shows only `IN` vs `OUT` or the user's group/role scope, leaking zero out-of-scope records from A.
   - **Live Config/Permission Effect & KPI/Audit Reconciliation**: Toggling config/permissions on A changes workflow behavior on B; actions on A reconcile with KPI counters and Audit Log rows on B.
6. **Cross-System Propagation**: Multi-system backend chain (`A -> B -> C` via API + `BoundedPoller`/`pollUntil`) or Hybrid (`A [API seed] -> B [UI verify] -> A [API verify]`).
