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


def detect_host_resources() -> tuple[int, float]:
    """Return `(cpu_cores, ram_gb)` of the current host (macOS / Linux)."""
    cpu_cores = os.cpu_count() or 2
    ram_gb = 8.0
    try:
        if os.name == "posix" and Path("/proc/meminfo").is_file():
            for line in Path("/proc/meminfo").read_text(encoding="utf-8", errors="ignore").splitlines():
                if line.startswith("MemTotal:"):
                    kb = int(line.split()[1])
                    ram_gb = kb / (1024 * 1024)
                    break
        else:
            out = subprocess.check_output(["sysctl", "-n", "hw.memsize"], text=True, stderr=subprocess.DEVNULL).strip()
            ram_gb = int(out) / (1024 ** 3)
    except (OSError, ValueError, subprocess.CalledProcessError):
        pass
    return cpu_cores, round(ram_gb, 2)


def resolve_concurrency(
    kind: str,
    env: Mapping[str, str] | None = None,
    cpu_cores: int | None = None,
    ram_gb: float | None = None,
) -> tuple[int, str]:
    """
    Compute safe maximum intra-layer concurrency from host CPU & RAM.

    Precedence:
    1. Explicit env override (`CI_THREADS` / `PW_WORKERS` for web / `API_THREADS` for api).
    2. Hardware-aware sizing with safe upper caps:
       - `mobile`: always 1 per physical device.
       - `api` (IO-bound): `min(max(2, cpu_cores), 8)`
       - `web` (Chromium RAM-bound ~2.5GB/worker): `min(max(2, cpu_cores // 2), max(1, int(ram_gb // 2.5)), 8)`
    """
    environ = os.environ if env is None else env
    normalized = kind.strip().lower()
    if normalized == "mobile":
        return 1, "mobile_single_device"

    override_keys = ("PW_WORKERS", "CI_THREADS") if normalized == "web" else ("API_THREADS", "CI_THREADS")
    for key in override_keys:
        raw = environ.get(key, "").strip()
        if raw.isdigit() and int(raw) >= 1:
            return int(raw), f"env:{key}={raw}"

    detected_cpu, detected_ram = detect_host_resources()
    cores = detected_cpu if cpu_cores is None else max(1, cpu_cores)
    ram = detected_ram if ram_gb is None else max(1.0, ram_gb)

    if normalized == "web":
        by_cpu = max(2, cores // 2)
        by_ram = max(1, int(ram // 2.5))
        workers = min(by_cpu, by_ram, 8)
        return max(1, workers), f"auto(web:{cores}c,{ram:.0f}GB)"

    threads = min(max(2, cores), 8)
    return threads, f"auto(api:{cores}c,{ram:.0f}GB)"


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description="Resolve CI policy or host-aware concurrency.")
    parser.add_argument("--concurrency", choices=["api", "web", "mobile"], help="Print optimal worker/thread count for this host.")
    args = parser.parse_args()
    if args.concurrency:
        count, _reason = resolve_concurrency(args.concurrency)
        print(count)
    else:
        print(resolve_policy().summary())
