# Shared coding standard

This is the canonical shared baseline for source projects in `Workspace`. Claude Code, Codex, and Antigravity are the supported coding agents. Repository-specific instructions may add framework, language, product, and security requirements, but should not create a second general AI rule set or rules for other coding agents.

The shared files are the only AI instruction source: `AGENTS.md` is the Codex and Antigravity entrypoint, `CLAUDE.md` imports it for Claude Code, and Antigravity also loads `.agents/rules/*.md`. Keep `CLAUDE.md` as an import-only adapter unless a project has a Claude-specific limitation that cannot live in the shared standard. Do not add AI instructions under `.cursor/` or `.github/`.

## Working rules

- Read the repository entrypoint and the rules relevant to the files being changed. Read deeper `AGENTS.md` files when working in their directories.
- Preserve existing architecture, public interfaces, dependency choices, and project conventions unless the requested change requires otherwise. Check the relevant documentation before changing framework-specific code.
- Keep changes within the requested scope. Do not overwrite user changes or remove project files as incidental cleanup.
- Keep secrets, credentials, private data, and machine-local settings out of source control.
- **Zero Temporary / Ad-Hoc Scripts, Scratch Folders, or Blind Staging (Anti-Leak Guard)**:
  - **Never create temporary scripts, one-off helpers, or scratch/dump folders inside any Git repository** (`tmp/`, `temp/`, `scratch/`, `.scratch/`, `debug/`, `dumps/`, `adhoc/`, `playground/`, `downloads/`, `debug_*`, `scratch_*`, `tmp_*`, `oneoff_*`, `*.har`, `*.token`, `*.secret`, `*.dump.*`). Even legitimate repo `scripts/` utilities MUST obey strict fail-fast configuration (`requireEnv` / `${VAR:?missing}`), NEVER containing hardcoded environment URLs, usernames, passwords, or tokens (not even as fallback defaults like `os.environ.get("PASS", "RealPass")` or `${PASSWORD:-RealPass}`).
  - If a temporary script or intermediate dump is needed to inspect an API/DOM/file during a session, write it **exclusively outside the Git repository** (e.g., `/tmp/...` or the agent's external scratch directory), pass secrets via runtime environment variables only, and **delete all temporary files immediately** after execution.
  - **Never run `git add .` or `git add -A`**: Before any commit, always run `git status --short` and `git diff`, stage **explicit intended file paths only**, and run `python3 scripts/check_hygiene.py` to guarantee zero scratch files or secrets can ever reach GitLab/GitHub.
- **Protect administrator accounts**: Never perform actions that could change an administrator account's availability, access, permissions, or credentials, including locking, disabling, deleting, changing or revoking roles/permissions, or resetting credentials. Do not use UI, API, database, or other tools for these actions; they can disrupt the team's and other users' operations. Read-only inspection is allowed when needed for the task.
- **Test data independence**: When a test depends on mutable business data, proactively recommend creating and owning its fixture through the application's API instead of borrowing an existing record whose owner or lifecycle is unknown. Prefer unique test data created by the test's setup flow, verify its initial state, and clean it up through the API when supported. Reuse only data created by that test or explicitly designated as a stable, test-owned fixture. If the needed API or safe cleanup path is missing, tell the user about the dependency and propose the API/setup capability needed; do not silently select an arbitrary existing record. For read-only tests, constrain queries to explicitly owned or designated test data.
- Do not publish, deploy, push, merge, or trigger remote jobs unless the user explicitly requests it.
- Run tests or verification only when requested or when the repository instructions require it. Report exactly what was run and its result.
- **Sequential Cross-Layer Execution & Worker Isolation**: Never run API and UI test suites concurrently against the same shared environment (`dev`/`qc`/`staging`). Always execute sequentially by test layer (complete the full API suite first, then run the UI suite); scale parallel workers strictly *within* a single suite/layer so suites never collide on shared master categories, registries, or RBAC state.
- **Language, Step Narrative & Comment Convention**:
  - Write all executable identifiers (classes, methods, variables, types, constants, logical locator names) in **English**.
  - Write **all** test suite/case titles (`test.describe`, `test`), reporter step labels (`this.step('...')`, `step('...')`), file-level spec docblocks, JSDoc/Javadoc, and inline comments in **Vietnamese** so the QC team reads reports, traces, and test scripts directly in Vietnamese.
  - **Mandatory Step-by-Step Vietnamese Comments in Test Bodies (API, Web & Mobile)**: Every logical step inside every test (`test(...)`, `@Test`) MUST have an explicit Vietnamese step comment immediately above the action/assertion (`// step 1 — "<mô tả thao tác hoặc kiểm chứng>"`, or `// Bước 1 [BEFORE] — ...`, `// Bước 2 [ACTION] — ...`, `// Bước 3 [AFTER] — ...`, `// [CLEANUP] — ...`), plus explain *why* for non-obvious OS quirks, concurrency, or business constraints.
  - **Exhaustive A–Z Completion & Cross-Screen Data Mapping (Beyond Isolated CRUD)**: When asked to automate a module or application A–Z, never stop at isolated single-screen CRUD + form validation. Always map every screen/endpoint, tab, KPI card, filter, modal, row action (`Xem`, `Sửa`, `Phân quyền`, `Đặt lại`, `Xoá`), validation, RBAC boundary, `Dashboard ↔ List ↔ Detail` consistency, **AND Cross-Screen / Cross-Module Relational Data Mapping (`Screen/API Source A ↔ Screen/API Consumer B`)** — verifying 1-1 dropdown/list set equality against active master records on A, status gating (`Inactive`/locked/deleted items on A hidden or blocked on B + `409 IN_USE` referential integrity), role/group/direction subsetting on B, config/permission toggles on A taking live effect on B, and KPI/audit-log aggregation from A onto B.
- **Conventional Commits**: Format every Git commit message in English using `<type>(<optional-scope>): <imperative summary>` (`feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert`), max 72 chars in the subject line, with no Vietnamese diacritics.
- **Semantic Versioning, `CHANGELOG.md` & Release Tag Notes**:
  - Whenever bumping a package or framework version (`package.json`, `pom.xml`) — especially published TypeScript packages (`@ots/playwright-core-ts`, `@ots/playwright-mobile-ts`, `@ots/qa-plane-bridge`) and Java Maven frameworks — strictly follow **SemVer (`MAJOR.MINOR.PATCH`)**: `MAJOR` for breaking API/config changes, `MINOR` for backward-compatible features/helpers, and `PATCH` for bug fixes, CI/CD, hygiene, or rule updates.
  - **Mandatory `CHANGELOG.md` Update**: Every version bump MUST update `CHANGELOG.md` (at the repository root AND inside each published TypeScript package directory, included in `package.json` `"files"`) following *Keep a Changelog* sections (`Added`, `Changed`, `Fixed`, `Security`, and `Consumer Upgrade Notes` whenever consumer action is needed).
  - **Annotated Git Tags with Explicit Change Summary**: Never create lightweight tags or vague one-line tag messages. Always create an annotated tag (`git tag -a vX.Y.Z`) whose tag message explicitly lists the key changes of that version so consumers and GitLab/GitHub Releases show exact release notes, and push the tag to GitLab so the CI `publish` / `deploy` pipeline publishes the exact version to GitLab Package Registry / Mac Mini Runner.
- **Framework & MCP Continuous Sync Loop**: Whenever any change is made to a shared framework (`framework-playwright`, `framework-appium`, `framework-api`) or `qa-plane-bridge`: (1) always apply the change in the canonical framework/MCP repo first, never patch consumer copies directly; (2) run `sync_ai_standards.py`, `scripts/check_hygiene.py`, and build/tests (`npm run check` / `mvn clean verify`); (3) update `CHANGELOG.md` + version when releasing; and (4) prompt the user (or execute when explicitly approved) to commit, tag (`vX.Y.Z`), and push to GitLab (`develop` + tag to trigger Package Registry publish / Mac Mini Runner CD) and GitHub (`main` + tag), keeping all repositories, registries, and runners continuously synchronized.
- Keep this file as the shared baseline. Put project-specific standards in that project's `.agents/rules/` and link them from its `AGENTS.md`.

## Synchronizing or bootstrapping AI standards

Run:

```sh
# Sync canonical rules, skills, .githooks, and hygiene guard across all workspace repos & templates
python3 /path/to/Workspace/scripts/sync_ai_standards.py

# Bootstrap a brand-new consumer repository (--stack ui | api)
python3 /path/to/Workspace/scripts/sync_ai_standards.py --init /path/to/new-project --stack ui
```

This keeps `.agents/rules/`, `.agents/skills/`, `.githooks/`, and `scripts/check_hygiene.py` identical across Claude Code, Codex, and Antigravity without manual copying.
