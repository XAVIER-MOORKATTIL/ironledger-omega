from __future__ import annotations

import datetime
from typing import Any

from .intake import parse_intake_payload
from .money import WorkerInputError, parse_iso_date, parse_minor_int_str


def _parse_date_obj(iso: str) -> datetime.date:
    return datetime.date.fromisoformat(parse_iso_date(iso))


def reconcile_payload(payload: dict[str, Any]) -> dict[str, Any]:
    statement_input = payload.get("statement")
    ledger_account = payload.get("ledgerAccount")
    raw_ledger_lines = payload.get("ledgerLines")
    raw_tol = payload.get("toleranceDays", 3)

    if not isinstance(statement_input, dict):
        raise WorkerInputError("invalid_statement", "statement object is required")
    if not isinstance(ledger_account, dict):
        raise WorkerInputError("invalid_ledger_account", "ledgerAccount object is required")
    if not isinstance(raw_ledger_lines, list):
        raise WorkerInputError("invalid_ledger_lines", "ledgerLines array is required")
    if not isinstance(raw_tol, int) or isinstance(raw_tol, bool) or raw_tol < 0 or raw_tol > 30:
        raise WorkerInputError("invalid_tolerance_days", "toleranceDays must be integer 0..30")

    target_ccy = str(ledger_account.get("currency") or "").strip().upper()
    if len(target_ccy) != 3:
        raise WorkerInputError("invalid_currency", "ledgerAccount currency must be 3-letter ISO code")

    stmt_parsed = parse_intake_payload(statement_input)
    stmt_rows: list[dict[str, Any]] = []
    currency_mismatches: list[dict[str, Any]] = []
    for row in stmt_parsed["rows"]:
        if row["currency"] != target_ccy:
            currency_mismatches.append(row)
        else:
            stmt_rows.append(
                {
                    **row,
                    "_amt": parse_minor_int_str(row["amountMinor"]),
                    "_date": _parse_date_obj(row["entryDate"]),
                }
            )

    ledger_rows: list[dict[str, Any]] = []
    for item in raw_ledger_lines:
        if not isinstance(item, dict):
            continue
        if str(item.get("currency") or "").strip().upper() != target_ccy:
            continue
        amt = parse_minor_int_str(str(item.get("amountMinor") or "0"))
        dt = _parse_date_obj(str(item.get("entryDate") or ""))
        ledger_rows.append(
            {
                "lineId": str(item.get("lineId") or ""),
                "entryId": str(item.get("entryId") or ""),
                "entryDate": dt.isoformat(),
                "amountMinor": str(amt),
                "description": str(item.get("description") or ""),
                "_amt": amt,
                "_date": dt,
            }
        )

    matched_stmt_idx: set[int] = set()
    matched_ledger_idx: set[int] = set()
    matched_exact: list[dict[str, Any]] = []
    matched_window: list[dict[str, Any]] = []

    # Index ledger rows by (amountMinor, entryDate) for Pass 1 exact matching
    exact_index: dict[tuple[int, str], list[int]] = {}
    for l_idx, l_row in enumerate(ledger_rows):
        key = (l_row["_amt"], l_row["entryDate"])
        exact_index.setdefault(key, []).append(l_idx)

    for s_idx, s_row in enumerate(stmt_rows):
        key = (s_row["_amt"], s_row["entryDate"])
        bucket = exact_index.get(key)
        if not bucket:
            continue
        while bucket:
            cand = bucket.pop(0)
            if cand not in matched_ledger_idx:
                matched_stmt_idx.add(s_idx)
                matched_ledger_idx.add(cand)
                l_row = ledger_rows[cand]
                matched_exact.append(
                    {
                        "statementRowNumber": s_row["rowNumber"],
                        "ledgerLineId": l_row["lineId"],
                        "ledgerEntryId": l_row["entryId"],
                        "entryDate": s_row["entryDate"],
                        "amountMinor": s_row["amountMinor"],
                        "dateDiffDays": 0,
                    }
                )
                break

    # Pass 2: match remaining rows with identical amountMinor within +-toleranceDays
    amt_index: dict[int, list[int]] = {}
    for l_idx, l_row in enumerate(ledger_rows):
        if l_idx in matched_ledger_idx:
            continue
        amt_index.setdefault(l_row["_amt"], []).append(l_idx)

    for s_idx, s_row in enumerate(stmt_rows):
        if s_idx in matched_stmt_idx:
            continue
        candidates = amt_index.get(s_row["_amt"])
        if not candidates:
            continue
        best_idx: int | None = None
        best_diff = raw_tol + 1
        for l_idx in candidates:
            if l_idx in matched_ledger_idx:
                continue
            diff = abs((s_row["_date"] - ledger_rows[l_idx]["_date"]).days)
            if diff <= raw_tol and diff < best_diff:
                best_diff = diff
                best_idx = l_idx
        if best_idx is not None:
            matched_stmt_idx.add(s_idx)
            matched_ledger_idx.add(best_idx)
            l_row = ledger_rows[best_idx]
            matched_window.append(
                {
                    "statementRowNumber": s_row["rowNumber"],
                    "statementDate": s_row["entryDate"],
                    "ledgerLineId": l_row["lineId"],
                    "ledgerEntryId": l_row["entryId"],
                    "ledgerDate": l_row["entryDate"],
                    "amountMinor": s_row["amountMinor"],
                    "dateDiffDays": best_diff,
                }
            )

    def strip_priv(row: dict[str, Any]) -> dict[str, Any]:
        return {k: v for k, v in row.items() if not k.startswith("_")}

    unmatched_stmt = [strip_priv(r) for i, r in enumerate(stmt_rows) if i not in matched_stmt_idx]
    unmatched_ledger = [strip_priv(r) for i, r in enumerate(ledger_rows) if i not in matched_ledger_idx]

    stmt_net = sum((r["_amt"] for r in stmt_rows), 0)
    ledger_net = sum((r["_amt"] for r in ledger_rows), 0)
    variance = stmt_net - ledger_net

    return {
        "ok": True,
        "intakeId": stmt_parsed["intakeId"],
        "currency": target_ccy,
        "toleranceDays": raw_tol,
        "reconciled": variance == 0 and len(unmatched_stmt) == 0 and len(unmatched_ledger) == 0 and len(currency_mismatches) == 0,
        "statementNetMinor": str(stmt_net),
        "ledgerNetMinor": str(ledger_net),
        "varianceMinor": str(variance),
        "counts": {
            "statementRows": len(stmt_rows),
            "ledgerLines": len(ledger_rows),
            "matchedExact": len(matched_exact),
            "matchedDateWindow": len(matched_window),
            "unmatchedStatement": len(unmatched_stmt),
            "unmatchedLedger": len(unmatched_ledger),
            "currencyMismatches": len(currency_mismatches),
        },
        "matchedExact": matched_exact,
        "matchedDateWindow": matched_window,
        "unmatchedStatement": unmatched_stmt,
        "unmatchedLedger": unmatched_ledger,
        "currencyMismatches": currency_mismatches,
        "formulaRiskCount": stmt_parsed["formulaRiskCount"],
        "warnings": stmt_parsed["warnings"],
    }