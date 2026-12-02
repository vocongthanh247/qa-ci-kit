---
trigger: always_on
description: Fail-fast configuration & anti-leak rules — zero hardcoded URLs, secrets, IDs, fallbacks, or temporary scratch files.
---

# Coding Rule: No Hardcoding, Fail-Fast Config & Anti-Leak Guard (`no-hardcode-config`)

## 1. Zero Hardcoding & Zero Silent Fallbacks
- **Never hardcode environment, tenant, location, or device targets**:
  - Do not hardcode environment URLs, internal hostnames, private lab IPs, redirect URIs, or SSO endpoints in Java, TypeScript, Python, or Shell code/specs.
  - Do not hardcode administrative/tenant identifiers (`wardCode`, `provinceCode`, `tenantId`, `propertyId` secrets), real product `bundleId`/`appPackage` in shared frameworks, physical `deviceId`/UDIDs, Apple signing `xcodeOrgId`/team IDs, or `.apk`/`.ipa` paths.
  - Do not commit credentials, tokens, OTPs, session caches (`.auth/`, `.mobile-state/`), `config-local*`, `.env*` (except `.example`), `.mobileprovision`, `.apk`/`.ipa`, or unredacted failure artifacts.
- **Fail-Fast Resolution Only (Zero Environment Fallbacks in Code)**:
  - **Strictly prohibited**: writing real-environment or credential defaults in code (`process.env.BASE_URL || 'https://dev...'`, `config.get("base.url", "https://staging...")`, `os.environ.get("PASSWORD", "...")`, `${PASSWORD:-...}`). Silent fallbacks cause tests during promotion (`dev -> qc -> staging -> uat`) to hit the wrong server or leak secrets.
  - Resolve all required targets via `requireEnv(key)` (TypeScript), `require(key)` / `FrameworkConfigValidator` (Java), `os.environ[key]` (Python), or `${VAR:?Missing VAR}` (Shell) so missing or placeholder values (`REPLACE_ME...`) fail immediately before launching a browser, HTTP client, or device session.
  - Committed baseline configs (`config`, `config.properties`, `application.properties`, `*.example`) hold only neutral placeholders or non-sensitive timeout defaults; real URLs, device UDIDs, locations (`test.location.*`), and credentials live exclusively in gitignored `config-local*` or masked CI/CD variables.
  - `Actor.alias` is a logical lookup key, never assumed to be a raw login username; test fixtures must use clearly synthetic unit-test values rather than realistic-looking secrets.

## 2. Generic Configuration Naming & UTF-8 Encoding
- Name consumer configuration holders generically (`ConsumerConfig`, `Config`, `env.ts`), never after a specific project or vendor (`<Project>Config`, `<Vendor>Config`).
- Always load `.properties`, `.csv`, and JSON fixtures with explicit `UTF-8` encoding (`StandardCharsets.UTF_8` / `'utf8'`) to preserve Vietnamese diacritics.

## 3. Zero Temporary / Ad-Hoc Files in Repo & No Blind Staging
- **Never create temporary folders or one-off scripts inside any Git repository**:
  - Prohibited paths/patterns inside repos: `tmp/`, `temp/`, `scratch/`, `.scratch/`, `debug/`, `dumps/`, `adhoc/`, `playground/`, `downloads/`, `debug_*`, `scratch_*`, `tmp_*`, `oneoff_*`, `*.har`, `*.token`, `*.secret`, `*.dump.*`.
  - If a one-off probe or inspection script is needed during debugging, create it **strictly outside the repository** (`/tmp/...` or external session scratch dir), pass secrets only via runtime env vars, and **delete it immediately** once finished.
- **Never run `git add .` or `git add -A`**:
  - Always inspect `git status --short` + `git diff`, stage explicit file paths only, and verify `python3 scripts/check_hygiene.py` passes (enforced by `.githooks/pre-commit` and GitLab CI).
