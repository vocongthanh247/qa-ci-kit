# Repository AI Instructions (`qa-plane-bridge`)

- Follow `.agents/rules/ai-coding-standard.md` and `.agents/rules/no-hardcode-config.md`.
- Keep this package 100% product-neutral and AI-agnostic: never hardcode company domains, Plane URLs, API keys, or consumer project names.
- Write all executable code (identifiers, errors, logs, CLI/MCP descriptions) in English; write JSDoc and architectural explanations in Vietnamese.
- **Continuous MCP Self-Upgrade Rule**: Whenever real-world usage hits a limitation, missing Plane field/filter, pagination cap, unsupported report format, or repeated manual workaround, do not accept permanent workarounds — proactively identify the gap and propose/implement a product-neutral upgrade to `qa-plane-bridge` (with schema validation, redaction, and unit tests).
- Run `npm run check` (`typecheck`, `lint`, `build`, `test`) before committing.
- **Internal GitLab Only (No GitHub)**: `qa-plane-bridge` is hosted exclusively on internal GitLab (`10.0.0.40/qc-quality-control/qa-plane-bridge`). Never add a GitHub remote or push this repository to GitHub.
