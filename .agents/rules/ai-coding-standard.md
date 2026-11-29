# Shared coding standard

This is the canonical shared baseline for source projects in `Workspace`. Claude Code, Codex, and Antigravity are the supported coding agents. Repository-specific instructions may add framework, language, product, and security requirements, but should not create a second general AI rule set or rules for other coding agents.

The shared files are the only AI instruction source: `AGENTS.md` is the Codex and Antigravity entrypoint, `CLAUDE.md` imports it for Claude Code, and Antigravity also loads `.agents/rules/*.md`. Keep `CLAUDE.md` as an import-only adapter unless a project has a Claude-specific limitation that cannot live in the shared standard. Do not add AI instructions under `.cursor/` or `.github/`.

## Working rules

- Read the repository entrypoint and the rules relevant to the files being changed. Read deeper `AGENTS.md` files when working in their directories.
- Preserve existing architecture, public interfaces, dependency choices, and project conventions unless the requested change requires otherwise. Check the relevant documentation before changing framework-specific code.
- Keep changes within the requested scope. Do not overwrite user changes or remove project files as incidental cleanup.
- Keep secrets, credentials, private data, and machine-local settings out of source control.
- **Protect administrator accounts**: Never perform actions that could change an administrator account's availability, access, permissions, or credentials, including locking, disabling, deleting, changing or revoking roles/permissions, or resetting credentials. Do not use UI, API, database, or other tools for these actions; they can disrupt the team's and other users' operations. Read-only inspection is allowed when needed for the task.
- **Test data independence**: When a test depends on mutable business data, proactively recommend creating and owning its fixture through the application's API instead of borrowing an existing record whose owner or lifecycle is unknown. Prefer unique test data created by the test's setup flow, verify its initial state, and clean it up through the API when supported. Reuse only data created by that test or explicitly designated as a stable, test-owned fixture. If the needed API or safe cleanup path is missing, tell the user about the dependency and propose the API/setup capability needed; do not silently select an arbitrary existing record. For read-only tests, constrain queries to explicitly owned or designated test data.
- Do not publish, deploy, push, merge, or trigger remote jobs unless the user explicitly requests it.
- Run tests or verification only when requested or when the repository instructions require it. Report exactly what was run and its result.
- **Language & Comment Convention ("Why, not What")**: Write all executable code (classes, methods, variables, logical locator names, assertion messages, logs) in **English**. Write domain/business explanations, JSDoc/Javadoc, and complex technical comments in **Vietnamese** — always explain *why* (intent, OS quirks, concurrency/security constraints, business flow) so teammates immediately understand without asking, rather than repeating the function name.
- **Conventional Commits**: Format every Git commit message in English using `<type>(<optional-scope>): <imperative summary>` (`feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert`), max 72 chars in the subject line, with no Vietnamese diacritics.
- **Framework & MCP Continuous Sync Loop**: Whenever any change is made to a shared framework (`framework-playwright`, `framework-appium`, `framework-api`) or `qa-plane-bridge`: (1) always apply the change in the canonical framework/MCP repo first, never patch consumer copies directly; (2) run `--sync-rules`, `scripts/check_hygiene.py`, and build/tests (`npm run check` / `mvn clean verify`); (3) propagate updated rules/artifacts to active consumer repos; and (4) prompt the user (or execute when explicitly approved) to commit and push immediately to GitHub (`main`) and GitLab (`develop`), plus update the Mac Mini runner (`git pull && npm run build`), so all repositories and runners stay continuously synchronized.
- Keep this file as the shared baseline. Put project-specific standards in that project's `.agents/rules/` and link them from its `AGENTS.md`.

## Installing the standard in a source project

Run:

```sh
python3 /path/to/Workspace/scripts/apply_ai_standard.py /path/to/project
```

The installer copies this canonical file to `.agents/rules/ai-coding-standard.md`, preserves existing project instructions, and adds the minimal entrypoints needed by Claude Code, Codex, and Antigravity.
