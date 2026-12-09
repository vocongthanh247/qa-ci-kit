#!/usr/bin/env python3
"""
Shared CI execution policy resolver for consumer repositories (API / Web / Mobile).

Precedence (Golden Path + Explicit Override):
1. Explicit CI variable override (`CI_SUITE`, `TARGET_MODULES` / `TARGET_PORTAL` / `CI_MODULES`)
   — highest priority on ALL pipeline sources (`schedule`, `web`, `push`, `merge_request_event`).
2. `schedule` / `web` pipeline triggers
   — default to `suite="full"` and ALL targets (`ignore_diff=True`), strictly ignoring
     commit-message directives (`[ci:smoke]`, `[ci:<target>]`) from HEAD.
3. `push` / `merge_request_event` (and local runs)
   — honor `[ci:full]`, `[ci:smoke]`, and `[ci:<target>]` in commit message;
     default to `suite="smoke"` on changed modules/portals from `git diff`.
"""
from __future__ import annotations

from dataclasses import dataclass
import os
from pathlib import Path
import re
import subprocess
from typing import Mapping

CI_DIRECTIVE_RE = re.compile(r"\[ci:([^\]]+)\]", re.I)
SUITE_VALUES = frozenset({"full", "smoke"})
ALL_TARGET_ALIASES = frozenset({"all", "*"})
TARGET_ENV_KEYS = ("TARGET_MODULES", "TARGET_PORTAL", "CI_MODULES")
FULL_TRIGGER_SOURCES = frozenset({"schedule", "web"})


@dataclass(frozen=True)
class CiPolicy:
    source: str
    suite: str
    suite_reason: str
    targets: tuple[str, ...]
    targets_reason: str
    ignore_diff: bool

    def summary(self) -> str:
        target_desc = ",".join(self.targets) if self.targets else ("all" if self.ignore_diff else "changed-diff")
        return (
            f"[ci-policy] source={self.source} "
            f"suite={self.suite} (reason={self.suite_reason}) "
            f"targets={target_desc} (reason={self.targets_reason})"
        )


def normalize_token(value: str) -> str:
    return re.sub(r"[^a-z0-9]", "", value.lower())


def read_commit_message(root: Path | None = None, env: Mapping[str, str] | None = None) -> str:
    environ = os.environ if env is None else env
    msg = environ.get("CI_COMMIT_MESSAGE", "")
    if msg:
        return msg
    if root is None:
        return ""
    try:
        return subprocess.check_output(
            ["git", "log", "-1", "--pretty=%B"],
            cwd=root,
            text=True,
            stderr=subprocess.DEVNULL,
        )
    except (subprocess.CalledProcessError, FileNotFoundError):
        return ""


def _parse_tokens(raw: str) -> list[str]:
    tokens: list[str] = []
    for part in raw.split(","):
        stripped = part.strip().lower()
        if stripped in ALL_TARGET_ALIASES:
            return ["*"]
        norm = normalize_token(part)
        if norm:
            tokens.append(norm)
    return tokens


def resolve_policy(root: Path | None = None, env: Mapping[str, str] | None = None) -> CiPolicy:
    environ = os.environ if env is None else env
    source = (environ.get("CI_PIPELINE_SOURCE", "") or "local").strip().lower()
    is_full_trigger = source in FULL_TRIGGER_SOURCES

    # 1. Resolve suite (smoke vs full)
    env_suite = environ.get("CI_SUITE", "").strip().lower()
    if env_suite in SUITE_VALUES:
        suite = env_suite
        suite_reason = f"env:CI_SUITE={env_suite}"
    elif is_full_trigger:
        suite = "full"
        suite_reason = f"{source}_default"
    else:
        msg_lower = read_commit_message(root=root, env=environ).lower()
        if "[ci:full]" in msg_lower:
            suite = "full"
            suite_reason = "commit:[ci:full]"
        elif "[ci:smoke]" in msg_lower:
            suite = "smoke"
            suite_reason = "commit:[ci:smoke]"
        else:
            suite = "smoke"
            suite_reason = f"{source}_default"

    # 2. Resolve targets (explicit override > schedule/web all > commit directive > git diff)
    env_targets: list[str] = []
    env_target_key = ""
    for key in TARGET_ENV_KEYS:
        raw = environ.get(key, "").strip()
        if raw:
            env_targets = _parse_tokens(raw)
            env_target_key = key
            break

    if env_targets == ["*"]:
        targets: tuple[str, ...] = ()
        targets_reason = f"env:{env_target_key}=all"
        ignore_diff = True
    elif env_targets:
        targets = tuple(env_targets)
        targets_reason = f"env:{env_target_key}"
        ignore_diff = True
    elif is_full_trigger:
        targets = ()
        targets_reason = f"{source}_all"
        ignore_diff = True
    else:
        msg = read_commit_message(root=root, env=environ)
        directive_tokens: list[str] = []
        run_all = False
        for raw in CI_DIRECTIVE_RE.findall(msg):
            parsed = _parse_tokens(raw)
            if parsed == ["*"]:
                run_all = True
                break
            for tok in parsed:
                if tok not in SUITE_VALUES and tok not in directive_tokens:
                    directive_tokens.append(tok)
        if run_all:
            targets = ()
            targets_reason = "commit:[ci:all]"
            ignore_diff = True
        elif directive_tokens:
            targets = tuple(directive_tokens)
            targets_reason = "commit:[ci:...]"
            ignore_diff = True
        else:
            targets = ()
            targets_reason = "git_diff"
            ignore_diff = False

    return CiPolicy(
        source=source,
        suite=suite,
        suite_reason=suite_reason,
        targets=targets,
        targets_reason=targets_reason,
        ignore_diff=ignore_diff,
    )
