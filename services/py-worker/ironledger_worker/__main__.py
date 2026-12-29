from __future__ import annotations

import argparse
import json
import os
import platform
import sys
from typing import Any

from .money import WorkerInputError

MAX_STDIN_BYTES = 4_194_304


def get_mem() -> tuple[str | None, str | None]:
    try:
        with open("/proc/self/status", "r", encoding="utf-8") as f:
            lines = f.readlines()
            vm_rss = next((ln.split(":", 1)[1].strip() for ln in lines if ln.startswith("VmRSS")), None)
            vm_hwm = next((ln.split(":", 1)[1].strip() for ln in lines if ln.startswith("VmHWM")), None)
            return vm_rss, vm_hwm
    except OSError:
        return None, None


def _read_stdin_json() -> dict[str, Any]:
    if sys.stdin.isatty():
        raise WorkerInputError("missing_input", "Expected JSON payload on stdin")
    raw = sys.stdin.read(MAX_STDIN_BYTES + 1)
    if len(raw.encode("utf-8")) > MAX_STDIN_BYTES:
        raise WorkerInputError("input_too_large", "Worker stdin payload exceeds 4 MB")
    if not raw.strip():
        raise WorkerInputError("missing_input", "Empty stdin payload")
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise WorkerInputError("invalid_json", "Invalid JSON input on stdin") from exc
    if not isinstance(parsed, dict):
        raise WorkerInputError("invalid_input", "Input JSON must be an object")
    return parsed


def _emit(data: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(data, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def ping() -> None:
    vm_rss, vm_hwm = get_mem()
    _emit(
        {
            "ok": True,
            "python_version": sys.version,
            "platform": platform.platform(),
            "pid": os.getpid(),
            "vm_rss_kb": vm_rss,
            "vm_hwm_kb": vm_hwm,
        }
    )


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--mode",
        choices=["ping", "parse-intake", "reconcile", "forensics", "verify-audit"],
        required=True,
    )
    args = parser.parse_args()

    if args.mode == "ping":
        if not sys.stdin.isatty():
            try:
                _ = sys.stdin.read(1024)
            except OSError:
                pass
        ping()
        return 0

    try:
        payload = _read_stdin_json()
        from .forensics import run_forensics, verify_audit_chain
        from .intake import parse_intake_payload
        from .reconcile import reconcile_payload

        if args.mode == "parse-intake":
            result = parse_intake_payload(payload)
        elif args.mode == "reconcile":
            result = reconcile_payload(payload)
        elif args.mode == "forensics":
            result = run_forensics(payload)
        elif args.mode == "verify-audit":
            tenant_id = str(payload.get("tenantId") or "")
            events = payload.get("auditEvents")
            if not isinstance(events, list):
                raise WorkerInputError("invalid_audit_events", "auditEvents array is required")
            result = {"ok": True, **verify_audit_chain(tenant_id, events)}
        else:
            raise WorkerInputError("unsupported_mode", args.mode)

        vm_rss, vm_hwm = get_mem()
        result["workerMetrics"] = {
            "pythonVersion": platform.python_version(),
            "vmRssKb": vm_rss,
            "vmHwmKb": vm_hwm,
        }
        _emit(result)
        return 0
    except WorkerInputError as exc:
        _emit({"ok": False, "error": exc.code, "detail": exc.detail})
        return 1
    except Exception:
        _emit({"ok": False, "error": "worker_internal_error", "detail": "Unexpected worker failure"})
        return 1


if __name__ == "__main__":
    raise SystemExit(main())