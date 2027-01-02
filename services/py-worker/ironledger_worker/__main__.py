from __future__ import annotations

import argparse
import json
import os
import platform
import sys
import base64
import io
import datetime
from decimal import Decimal
from typing import Any

from .money import WorkerInputError

MAX_STDIN_BYTES = 4_194_304


def _parse_proc_kb(lines: list[str], key: str) -> int | None:
    prefix = f"{key}:"
    raw = next((ln.split(":", 1)[1].strip() for ln in lines if ln.startswith(prefix)), None)
    if not raw:
        return None
    parts = raw.split()
    return int(parts[0]) if parts and parts[0].isdigit() else None


def get_mem() -> tuple[int | None, int | None]:
    try:
        with open("/proc/self/status", "r", encoding="utf-8") as f:
            lines = f.readlines()
            return _parse_proc_kb(lines, "VmRSS"), _parse_proc_kb(lines, "VmHWM")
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
            "platform": f"{sys.platform}-{os.name}",
            "pid": os.getpid(),
            "vm_rss_kb": vm_rss,
            "vm_hwm_kb": vm_hwm,
        }
    )


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--mode",
        choices=["ping", "parse-intake", "reconcile", "forensics", "verify-audit", "dsa_audit", "merkle_proof", "analytics_report", "export-xlsx", "eval-rule", "export-pdf"],
        required=True,
    )
    args = parser.parse_args()

    if args.mode == "ping":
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
        elif args.mode == "dsa_audit":
            from .dsa.cycles import enumerate_cycles, tarjan_scc
            from .dsa.fuzzy import match_bank_narration
            from .dsa.intervals import detect_interval_overlaps
            from .dsa.streaming import pre_screen_utr_duplicates
            from .dsa.subset_sum import reconcile_split_settlement

            sub_task = str(payload.get("task") or "")
            if sub_task == "cycles":
                result = {"ok": True, "sccs": tarjan_scc(payload.get("graph", {})), "cycles": enumerate_cycles(payload.get("graph", {}))}
            elif sub_task == "subset_sum":
                result = {"ok": True, **reconcile_split_settlement(int(payload.get("targetMinor", 0)), payload.get("invoices", []), int(payload.get("toleranceMinor", 0)))}
            elif sub_task == "streaming":
                result = {"ok": True, **pre_screen_utr_duplicates(payload.get("utrList", []))}
            elif sub_task == "intervals":
                result = {"ok": True, "overlaps": detect_interval_overlaps(payload.get("intervals", []))}
            elif sub_task == "fuzzy":
                result = {"ok": True, "matches": match_bank_narration(str(payload.get("narration", "")), payload.get("vendors", []))}
            else:
                raise WorkerInputError("invalid_dsa_task", f"Unknown dsa task: {sub_task}")
        elif args.mode == "merkle_proof":
            from .dsa.merkle import MerkleTree, verify_merkle_proof

            items = payload.get("items", [])
            tree = MerkleTree(items)
            action = str(payload.get("action") or "root")
            if action == "proof":
                idx = int(payload.get("index", 0))
                proof = tree.get_proof(idx)
                result = {"ok": True, "root": tree.get_root(), "proof": proof}
            elif action == "verify":
                item = str(payload.get("item", ""))
                proof = payload.get("proof", [])
                root = str(payload.get("root", ""))
                valid = verify_merkle_proof(item, proof, root)
                result = {"ok": True, "valid": valid}
            else:
                result = {"ok": True, "root": tree.get_root()}
        elif args.mode == "analytics_report":
            sub_report = str(payload.get("reportType") or "")
            if sub_report == "simpson":
                from .analytics.simpson import analyze_simpsons_paradox
                result = {"ok": True, **analyze_simpsons_paradox(payload.get("periodA", []), payload.get("periodB", []))}
            elif sub_report == "robust_outliers":
                from .analytics.robust_outliers import robust_outlier_detection
                amounts = [int(x) for x in payload.get("amountsMinor", [])]
                result = {"ok": True, **robust_outlier_detection(amounts)}
            elif sub_report == "settlement_lag":
                from .analytics.settlement_lag import predict_settlement_lag
                result = {"ok": True, **predict_settlement_lag(payload.get("invoices", []), str(payload.get("cutoffTs", "")))}
            elif sub_report == "waterfall":
                from .analytics.waterfall import calculate_waterfall_bridge
                result = {"ok": True, **calculate_waterfall_bridge(int(payload.get("priorNetMinor", 0)), int(payload.get("currentNetMinor", 0)), payload.get("buckets", {}))}
            else:
                raise WorkerInputError("invalid_analytics_report", f"Unknown analytics report: {sub_report}")
        elif args.mode == "export-xlsx":
            from .xlsx_writer import write_xlsx
            sheets = payload.get("sheets")
            if not isinstance(sheets, dict):
                 raise WorkerInputError("invalid_input", "Sheets must be a dict")
            output = io.BytesIO()
            write_xlsx(sheets, output)
            result = {"ok": True, "contentBase64": base64.b64encode(output.getvalue()).decode("utf-8")}
        elif args.mode == "eval-rule":
            from .rule_dsl import evaluate_rule
            rule = str(payload.get("rule") or "")
            ctx = payload.get("context", {})
            result = {"ok": True, "result": evaluate_rule(rule, ctx)}
        elif args.mode == "export-pdf":
            import hashlib
            from .pdf_report import generate_pdf
            sha256 = str(payload.get("sha256") or "")
            total_raw = payload.get("total") or "0"
            total = Decimal(str(total_raw))
            timestamp = str(payload.get("timestamp") or datetime.datetime.now(datetime.timezone.utc).isoformat())
            unicode_note = str(payload.get("unicode_note") or "")
            pdf_bytes = generate_pdf(sha256, total, timestamp, unicode_note=unicode_note)
            pdf_sha256 = hashlib.sha256(pdf_bytes).hexdigest()
            result = {
                "ok": True,
                "contentBase64": base64.b64encode(pdf_bytes).decode("utf-8"),
                "pdfSha256": pdf_sha256,
                "byteSize": len(pdf_bytes),
            }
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