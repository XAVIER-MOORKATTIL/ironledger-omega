from __future__ import annotations

import base64
import binascii
import hashlib
import re
from typing import Any

from .csv_reader import read_csv_table
from .money import (
    WorkerInputError,
    neutralize_csv_text,
    parse_amount_to_minor,
    parse_currency,
    parse_iso_date,
)
from .xlsx_reader import read_xlsx_table

HEADER_ALIASES = {
    "date": "date",
    "entry_date": "date",
    "posting_date": "date",
    "tx_date": "date",
    "transaction_date": "date",
    "description": "description",
    "memo": "description",
    "narration": "description",
    "details": "description",
    "account": "account_code",
    "account_code": "account_code",
    "acct": "account_code",
    "acct_code": "account_code",
    "currency": "currency",
    "ccy": "currency",
    "amount": "amount",
    "amount_minor": "amount_minor",
    "net_amount": "amount",
    "debit": "debit",
    "credit": "credit",
    "reference": "reference",
    "ref": "reference",
    "external_id": "reference",
    "id": "reference",
}


def _norm_header(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", "_", name.strip().lower()).strip("_")


def _decode_input_bytes(payload: dict[str, Any]) -> tuple[bytes, str]:
    filename = str(payload.get("filename") or "upload.csv").strip()[:160]
    fmt = str(payload.get("format") or "").strip().lower()
    if not fmt:
        if filename.lower().endswith(".xlsx"):
            fmt = "xlsx"
        elif filename.lower().endswith(".csv"):
            fmt = "csv"
        else:
            raise WorkerInputError("unsupported_format", "Only .csv and .xlsx formats are supported")
    if fmt not in ("csv", "xlsx"):
        raise WorkerInputError("unsupported_format", f"Unsupported format: {fmt}")

    if fmt == "csv" and isinstance(payload.get("csvText"), str):
        raw = payload["csvText"].encode("utf-8")
        return raw, fmt

    b64 = payload.get("contentBase64")
    if not isinstance(b64, str) or not b64.strip():
        raise WorkerInputError("missing_file_content", "Provide contentBase64 or csvText")
    try:
        raw = base64.b64decode(b64.strip(), validate=True)
    except (binascii.Error, ValueError) as exc:
        raise WorkerInputError("invalid_base64", "Invalid base64 payload") from exc
    return raw, fmt


def _build_column_map(headers: list[str]) -> dict[str, int]:
    col_map: dict[str, int] = {}
    for idx, h in enumerate(headers):
        norm = _norm_header(h)
        canonical = HEADER_ALIASES.get(norm)
        if canonical and canonical not in col_map:
            col_map[canonical] = idx
    if "date" not in col_map:
        raise WorkerInputError("missing_column", "Required column missing: date")
    has_amount = ("amount" in col_map) or ("amount_minor" in col_map) or ("debit" in col_map and "credit" in col_map)
    if not has_amount:
        raise WorkerInputError("missing_column", "Required column missing: amount, amount_minor, or debit+credit")
    return col_map


def parse_intake_payload(payload: dict[str, Any]) -> dict[str, Any]:
    raw_bytes, fmt = _decode_input_bytes(payload)
    filename = str(payload.get("filename") or f"upload.{fmt}").strip()[:160]
    default_currency = payload.get("defaultCurrency")
    default_ccy = str(default_currency).strip().upper() if isinstance(default_currency, str) and default_currency.strip() else None
    amount_mode = str(payload.get("amountMode") or "auto").strip().lower()
    if amount_mode not in ("auto", "major", "minor"):
        raise WorkerInputError("invalid_amount_mode", f"Unsupported amountMode: {amount_mode}")

    if fmt == "xlsx":
        headers, raw_rows, warnings = read_xlsx_table(raw_bytes)
    else:
        headers, raw_rows, warnings = read_csv_table(raw_bytes)

    col_map = _build_column_map(headers)
    digest = hashlib.sha256(raw_bytes).hexdigest()
    intake_id = f"intake-{digest[:16]}"

    rows: list[dict[str, Any]] = []
    skipped_rows = 0
    formula_risk_count = 0
    currency_totals: dict[str, int] = {}
    seen_fps: dict[str, int] = {}
    duplicate_fps: list[str] = []

    def cell(values: list[str], key: str) -> str:
        idx = col_map.get(key)
        if idx is None or idx >= len(values):
            return ""
        return values[idx].strip()

    for row_num, values in raw_rows:
        try:
            date_iso = parse_iso_date(cell(values, "date"))
            ccy = parse_currency(cell(values, "currency"), default_ccy)

            raw_amt_minor = cell(values, "amount_minor")
            raw_amt = cell(values, "amount")
            raw_debit = cell(values, "debit")
            raw_credit = cell(values, "credit")

            if raw_amt_minor:
                amount_minor = parse_amount_to_minor(raw_amt_minor, ccy, "minor")
            elif raw_amt:
                amount_minor = parse_amount_to_minor(raw_amt, ccy, amount_mode)
            elif raw_debit or raw_credit:
                debit_val = parse_amount_to_minor(raw_debit, ccy, amount_mode) if raw_debit else 0
                credit_val = parse_amount_to_minor(raw_credit, ccy, amount_mode) if raw_credit else 0
                if debit_val < 0 or credit_val < 0:
                    raise WorkerInputError("negative_debit_or_credit", "Debit and credit columns must be non-negative")
                amount_minor = debit_val - credit_val
            else:
                raise WorkerInputError("missing_amount", "No amount value in row")

            if amount_minor == 0:
                skipped_rows += 1
                warnings.append({"code": "zero_amount_skipped", "row": row_num})
                continue

            raw_desc = cell(values, "description")
            raw_acct = cell(values, "account_code")
            raw_ref = cell(values, "reference")

            safe_desc, f_desc = neutralize_csv_text(raw_desc)
            safe_acct, f_acct = neutralize_csv_text(raw_acct)
            safe_ref, f_ref = neutralize_csv_text(raw_ref)
            formula_risk = f_desc or f_acct or f_ref
            if formula_risk:
                formula_risk_count += 1
                warnings.append({"code": "formula_injection_flagged", "row": row_num})

            fp_input = f"{date_iso}|{ccy}|{amount_minor}|{raw_acct}|{raw_desc}|{raw_ref}"
            fp = hashlib.sha256(fp_input.encode("utf-8")).hexdigest()[:16]
            seen_count = seen_fps.get(fp, 0) + 1
            seen_fps[fp] = seen_count
            is_dup = seen_count > 1
            if seen_count == 2:
                duplicate_fps.append(fp)

            currency_totals[ccy] = currency_totals.get(ccy, 0) + amount_minor
            rows.append(
                {
                    "rowNumber": row_num,
                    "entryDate": date_iso,
                    "currency": ccy,
                    "amountMinor": str(amount_minor),
                    "description": safe_desc,
                    "accountCode": safe_acct or None,
                    "reference": safe_ref or None,
                    "fingerprint": fp,
                    "duplicateInBatch": is_dup,
                    "formulaRisk": formula_risk,
                }
            )
        except WorkerInputError as exc:
            skipped_rows += 1
            if len(warnings) < 200:
                warnings.append({"code": exc.code, "row": row_num, "detail": exc.detail})

    return {
        "ok": True,
        "intakeId": intake_id,
        "sha256": digest,
        "format": fmt,
        "filename": filename,
        "rowCount": len(rows),
        "skippedRows": skipped_rows,
        "currencyTotals": {ccy: str(total) for ccy, total in sorted(currency_totals.items())},
        "duplicateFingerprints": duplicate_fps,
        "formulaRiskCount": formula_risk_count,
        "warningCount": len(warnings),
        "warnings": warnings[:100],
        "rows": rows,
    }