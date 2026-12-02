#!/usr/bin/env python3
"""Repository anti-leak & anti-scratch hygiene guard (pre-commit + CI).

Blocks:
1. Temporary/scratch/debug folders or one-off scripts (tmp/, scratch/, debug/, downloads/, debug_*, scratch_*, *.har, *.token, *.dump.*).
2. Local secret/binary files (config-local*, .env*, .apk, .ipa, .mobileprovision, .p12, .keystore, .jks, .pem, .key).
3. Embedded credentials in URIs, private lab IPs outside docs, hardcoded JWTs, private keys, and secret env fallbacks.
"""

from __future__ import annotations

import os
import pathlib
import re
import shutil
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]

IGNORED_WALK_DIRS = {
    ".git",
    "node_modules",
    "target",
    "dist",
    "dist-test",
    "test-results",
    "playwright-report",
    "mobilewright-report",
    "blob-report",
    ".m2",
    ".npm",
    ".cache",
    ".auth",
    ".mobile-state",
}

FORBIDDEN_FILENAME_PATTERNS = (
    re.compile(r"(^|/)config-local([^/]*\.properties)?$"),
    re.compile(r"(^|/)\.env(\.[^/]+)?$"),
    re.compile(
        r"(^|/)(?:tmp|temp|scratch|\.scratch|debug|dumps|adhoc|playground|downloads|\.auth|\.mobile-state)/",
        re.IGNORECASE,
    ),
    re.compile(r"(^|/)(?:debug|scratch|tmp|temp|dump|oneoff|adhoc)[_-][^/]+$", re.IGNORECASE),
    re.compile(r"\.dump\.[^/]+$", re.IGNORECASE),
    re.compile(
        r"\.(apk|ipa|mobileprovision|p12|keystore|jks|pem|key|har|token|secret|db|db-shm|db-wal)$",
        re.IGNORECASE,
    ),
)

ALLOWED_EXAMPLE_SUFFIXES = (".example", ".sample", ".template")

CREDENTIAL_URI_RE = re.compile(
    r"\b(?:https?|wss?|mongodb(?:\+srv)?|postgres(?:ql)?|mysql)://[^/\s:@]+:[^/\s@]+@[^/\s]+",
    re.IGNORECASE,
)
PRIVATE_IP_RE = re.compile(
    r"\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})\b"
)
JWT_TOKEN_RE = re.compile(
    r"\beyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\b"
)
PRIVATE_KEY_RE = re.compile(r"-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----")
ENV_SECRET_FALLBACK_RE = re.compile(
    r"""(?:os\.environ\.get\(\s*["'][A-Z0-9_]*(?:PASS(?:WORD)?|SECRET|API_KEY|TOKEN(?!_TTL|_EXP|_TIMEOUT|_URL|_PATH|_ENDPOINT))[A-Z0-9_]*["']\s*,\s*["'](?![\s$<{]|REPLACE_ME|\d+["'])[^"']{3,}["']"""
    r"""|\$\{[A-Z0-9_]*(?:PASS(?:WORD)?|SECRET|API_KEY|TOKEN(?!_TTL|_EXP|_TIMEOUT|_URL|_PATH|_ENDPOINT))[A-Z0-9_]*:-(?![\s$<{$]|REPLACE_ME|\d+\})[^}]{3,}\}"""
    r"""|process\.env\.[A-Z0-9_]*(?:PASS(?:WORD)?|SECRET|API_KEY|TOKEN(?!_TTL|_EXP|_TIMEOUT|_URL|_PATH|_ENDPOINT))[A-Z0-9_]*\s*(?:\|\||\?\?)\s*["'`](?![\s$<{]|REPLACE_ME|\d+["'`])[^"'`]{3,}["'`])"""
)

SKIP_CONTENT_SUFFIXES = {
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".jar", ".zip", ".lock", ".pdf", ".docx", ".xlsx"
}


def list_candidate_files() -> list[pathlib.Path]:
    if shutil.which("git") and (ROOT / ".git").exists():
        try:
            result = subprocess.run(
                ["git", "-C", str(ROOT), "ls-files", "--cached", "--others", "--exclude-standard"],
                check=True,
                capture_output=True,
                text=True,
            )
            paths: list[pathlib.Path] = []
            for raw in result.stdout.splitlines():
                rel = raw.strip()
                if rel and (ROOT / rel).is_file():
                    paths.append(ROOT / rel)
            return paths
        except (OSError, subprocess.SubprocessError):
            pass

    collected: list[pathlib.Path] = []
    for current_root, dirs, files in os.walk(ROOT):
        dirs[:] = [d for d in dirs if d not in IGNORED_WALK_DIRS]
        base = pathlib.Path(current_root)
        for name in files:
            if name == ".DS_Store" or name.endswith(".log") or name.startswith("config-local"):
                continue
            if name.endswith((".db", ".db-shm", ".db-wal")):
                continue
            collected.append(base / name)
    return sorted(collected)


def main() -> int:
    violations: list[str] = []
    for file_path in list_candidate_files():
        rel = file_path.relative_to(ROOT).as_posix()
        if rel == "scripts/check_hygiene.py":
            continue

        if not rel.endswith(ALLOWED_EXAMPLE_SUFFIXES):
            for pattern in FORBIDDEN_FILENAME_PATTERNS:
                if pattern.search(rel):
                    violations.append(f"[forbidden-file] {rel}")

        if file_path.suffix.lower() in SKIP_CONTENT_SUFFIXES or rel.endswith("package-lock.json"):
            continue

        is_test_file = (
            "/test/" in f"/{rel}" or "/tests/" in f"/{rel}"
            or rel.endswith(("Test.java", ".spec.ts", ".test.ts"))
        )

        try:
            text = file_path.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            continue

        for lineno, line in enumerate(text.splitlines(), start=1):
            if not is_test_file and CREDENTIAL_URI_RE.search(line):
                violations.append(f"[credential-uri] {rel}:{lineno}")
            if not rel.endswith(".md") and not rel.startswith("docs/") and not is_test_file and PRIVATE_IP_RE.search(line):
                violations.append(f"[private-ip] {rel}:{lineno}: {line.strip()}")
            if not is_test_file and not rel.endswith(".md"):
                if JWT_TOKEN_RE.search(line):
                    violations.append(f"[hardcoded-jwt] {rel}:{lineno}")
                if PRIVATE_KEY_RE.search(line):
                    violations.append(f"[private-key] {rel}:{lineno}")
                if ENV_SECRET_FALLBACK_RE.search(line):
                    violations.append(f"[secret-fallback] {rel}:{lineno}: {line.strip()}")

    if violations:
        print("Repository hygiene & anti-leak check failed:", file=sys.stderr)
        for item in violations:
            print(f"  - {item}", file=sys.stderr)
        return 1

    print("Repository hygiene & anti-leak check passed.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
