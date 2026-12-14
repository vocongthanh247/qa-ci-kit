#!/usr/bin/env python3
"""Fail-fast pre-flight target reachability & cloud-mock warm-up check for CI jobs.

Checks:
  1. --url <URL> (repeatable): verifies target server is reachable (DNS + TCP + TLS)
     and not returning gateway outage statuses (502/503/504). HTTP 2xx/3xx/401/403/404
     count as reachable (server is alive).
  2. --warmup-url <URL> (repeatable): wakes up free-tier cloud mock servers (e.g. Render
     /health) with a longer timeout before tests start.

On failure, prints `[PREFLIGHT_FAILED] ...` and exits 1 so notify_telegram.py classifies
the outage under `Runner / target infra` instead of `Test cases`.
"""

from __future__ import annotations

import argparse
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

GATEWAY_DOWN_CODES = {502, 503, 504}
DEFAULT_UA = "QACiPreflight/1.0"


def _normalize_health_url(raw_url: str) -> str:
    parsed = urllib.parse.urlparse(raw_url.strip())
    if not parsed.scheme or not parsed.netloc:
        return raw_url.strip()
    if parsed.path in ("", "/"):
        return f"{parsed.scheme}://{parsed.netloc}/health"
    return raw_url.strip()


def probe_url(
    url: str,
    timeout: float = 10.0,
    retries: int = 1,
    require_ok: bool = False,
    insecure: bool = False,
) -> tuple[bool, str]:
    """Return (ok, message) for one HTTP(S) target."""
    ctx = ssl._create_unverified_context() if insecure else ssl.create_default_context()
    last_err = ""
    attempts = max(1, retries + 1)

    for attempt in range(1, attempts + 1):
        req = urllib.request.Request(
            url,
            headers={"User-Agent": DEFAULT_UA, "Accept": "*/*"},
            method="GET",
        )
        t0 = time.monotonic()
        try:
            with urllib.request.urlopen(req, timeout=timeout, context=ctx) as resp:
                ms = int((time.monotonic() - t0) * 1000)
                code = resp.status
                if code in GATEWAY_DOWN_CODES:
                    last_err = f"HTTP {code} ({ms}ms)"
                else:
                    return True, f"HTTP {code} ({ms}ms)"
        except urllib.error.HTTPError as err:
            ms = int((time.monotonic() - t0) * 1000)
            if not require_ok and err.code not in GATEWAY_DOWN_CODES and err.code < 500:
                return True, f"HTTP {err.code} reachable ({ms}ms)"
            last_err = f"HTTP {err.code} ({ms}ms)"
        except Exception as exc:
            ms = int((time.monotonic() - t0) * 1000)
            last_err = f"{type(exc).__name__}: {exc} ({ms}ms)"

        if attempt < attempts:
            time.sleep(min(2 * attempt, 5))

    return False, last_err


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Fail-fast CI target pre-flight & warm-up check.")
    parser.add_argument("--url", action="append", default=[], help="Target portal/API URL to verify reachability.")
    parser.add_argument("--warmup-url", action="append", default=[], help="Cloud mock URL to warm up (/health).")
    parser.add_argument("--timeout", type=float, default=10.0, help="Timeout in seconds for --url checks.")
    parser.add_argument("--warmup-timeout", type=float, default=60.0, help="Timeout in seconds for --warmup-url.")
    parser.add_argument("--retries", type=int, default=1, help="Retry count on transient errors.")
    parser.add_argument("--insecure", action="store_true", help="Skip TLS certificate verification.")
    args = parser.parse_args(argv)

    urls = [u.strip() for u in args.url if u and u.strip()]
    warmups = [u.strip() for u in args.warmup_url if u and u.strip()]

    if not urls and not warmups:
        print("[preflight] No URLs provided; skipping.")
        return 0

    for raw in urls:
        ok, detail = probe_url(raw, timeout=args.timeout, retries=args.retries, require_ok=False, insecure=args.insecure)
        if not ok:
            print(f"[PREFLIGHT_FAILED] Target unreachable {raw} -> {detail}", file=sys.stderr)
            return 1
        print(f"[preflight] Target OK: {raw} -> {detail}")

    for raw in warmups:
        health_url = _normalize_health_url(raw)
        ok, detail = probe_url(
            health_url,
            timeout=args.warmup_timeout,
            retries=max(1, args.retries),
            require_ok=True,
            insecure=args.insecure,
        )
        if not ok:
            print(f"[PREFLIGHT_FAILED] Warm-up failed {health_url} -> {detail}", file=sys.stderr)
            return 1
        print(f"[preflight] Warm-up OK: {health_url} -> {detail}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
