---
trigger: always_on
description: Fail-fast configuration rules — zero hardcoded URLs, bundle IDs, device UDIDs, or credentials.
---

# Coding Rule: No Hardcoding & Fail-Fast Configuration

## 1. Zero Hardcoding in Source Control
- **Never hardcode environment or device targets**:
  - Do not hardcode environment URLs, internal hostnames, private lab IPs, redirect URIs, or SSO endpoints in Java/TypeScript code or specs.
  - Do not hardcode mobile `bundleId`/`appPackage` of real products in shared frameworks, physical `deviceId`/UDIDs, signing team IDs, `.apk`/`.ipa` paths, or administrative location/tenant codes (`wardCode`, `provinceCode`, `tenantId`).
  - Do not commit credentials, tokens, OTPs, session cache files, `config-local*`, `.mobileprovision`, `.apk`/`.ipa`, or unredacted failure artifacts.
- **No Silent Environment Fallbacks in Code**:
  - Never write fallback defaults pointing to a real environment in code (e.g. `process.env.BASE_URL || 'https://dev...'` or `config.get("base.url", "https://staging...")`). A missing variable during environment promotion (`dev -> staging -> uat`) would silently execute tests against the wrong server.
  - Always resolve required environment targets fail-fast via `requireEnv(key)` (TypeScript) or `require(key)` / `FrameworkConfigValidator` (Java) so missing or placeholder values (`REPLACE_ME...`) fail immediately before launching a browser or allocating a device.
  - Committed baseline files (`config`, `application.properties`) may hold only neutral placeholders or non-environment defaults; real URLs, device IDs, and credentials live exclusively in gitignored `config-local*` (local) or masked/protected CI/CD variables.

## 2. Generic Configuration Naming
- Name consumer configuration holders generically (`ConsumerConfig`, `Config`, `env.ts`), never after a specific project or company name.
- Keep UTF-8 encoding explicit when loading `.properties` or fixture files containing Vietnamese diacritics.
