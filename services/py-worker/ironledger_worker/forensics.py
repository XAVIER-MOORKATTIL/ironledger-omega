from __future__ import annotations

import hashlib
from decimal import Decimal, ROUND_HALF_UP
from typing import Any

from .money import WorkerInputError, parse_minor_int_str

ZERO_HASH = "0" * 64
MIN_BENFORD_SAMPLE = 110
QUANT_3 = Decimal("0.001")
QUANT_4 = Decimal("0.0001")

# Exact 10-digit Benford expected proportions: log10(1 + 1/d)
BENFORD_PROBS: dict[int, Decimal] = {
    1: Decimal("0.3010299957"),
    2: Decimal("0.1760912591"),
    3: Decimal("0.1249387366"),
    4: Decimal("0.0969100130"),
    5: Decimal("0.0791812460"),
    6: Decimal("0.0669467896"),
    7: Decimal("0.0579919470"),
    8: Decimal("0.0511525224"),
    9: Decimal("0.0457574906"),
}

# Chi-squared critical values for df=8
CHI2_P05 = Decimal("15.507")
CHI2_P01 = Decimal("20.090")
CHI2_P001 = Decimal("26.125")


def verify_audit_chain(tenant_id: str, events: list[dict[str, Any]]) -> dict[str, Any]:
    if not tenant_id:
        raise WorkerInputError("invalid_tenant_id", "tenantId is required")

    expected_seq = 1
    expected_prev = ZERO_HASH
    checked = 0

    for row in events:
        seq_str = str(row.get("seq") or "")
        if not seq_str.isdigit():
            return {"valid": False, "brokenAtSeq": seq_str, "reason": "invalid_seq", "checkedCount": str(checked)}
        seq = int(seq_str)
        if seq != expected_seq:
            return {"valid": False, "brokenAtSeq": seq_str, "reason": "sequence_gap", "checkedCount": str(checked)}

        prev_hash = str(row.get("prevHash") or "")
        if prev_hash != expected_prev:
            return {"valid": False, "brokenAtSeq": seq_str, "reason": "prev_hash_mismatch", "checkedCount": str(checked)}

        actor = str(row.get("actor") or "")
        action = str(row.get("action") or "")
        entity_type = str(row.get("entityType") or "")
        entity_id = str(row.get("entityId") or "")
        payload_text = str(row.get("payloadText") or "")
        created_at_utc = str(row.get("createdAtUtc") or "")
        entry_hash = str(row.get("entryHash") or "")

        canonical = (
            f"{prev_hash}|{seq_str}|{tenant_id}|"
            f"{len(actor.encode('utf-8'))}:{actor}|"
            f"{len(action.encode('utf-8'))}:{action}|"
            f"{len(entity_type.encode('utf-8'))}:{entity_type}|"
            f"{len(entity_id.encode('utf-8'))}:{entity_id}|"
            f"{len(payload_text.encode('utf-8'))}:{payload_text}|"
            f"{created_at_utc}"
        )
        computed = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
        if entry_hash != computed:
            return {"valid": False, "brokenAtSeq": seq_str, "reason": "entry_hash_mismatch", "checkedCount": str(checked)}

        expected_prev = entry_hash
        expected_seq += 1
        checked += 1

    return {
        "valid": True,
        "eventCount": str(checked),
        "lastSeq": str(expected_seq - 1),
        "headHash": expected_prev,
    }


def _check_balance_and_anomalies(entries: list[dict[str, Any]]) -> tuple[dict[str, Any], list[dict[str, Any]], dict[str, Any], list[int]]:
    unbalanced: list[dict[str, Any]] = []
    dup_buckets: dict[tuple[str, str, str, int], list[str]] = {}
    abs_amounts: list[int] = []
    total_lines = 0
    round_100 = 0
    round_1000 = 0

    for entry in entries:
        entry_id = str(entry.get("id") or "")
        entry_date = str(entry.get("entryDate") or "")
        status = str(entry.get("status") or "posted")
        lines = entry.get("lines") or []
        if not isinstance(lines, list) or len(lines) < 2:
            unbalanced.append({"entryId": entry_id, "reason": "fewer_than_two_lines"})
            continue

        by_ccy: dict[str, tuple[int, int]] = {}
        for line in lines:
            if not isinstance(line, dict):
                continue
            ccy = str(line.get("currency") or "").strip().upper()
            acct_id = str(line.get("accountId") or "")
            amt = parse_minor_int_str(str(line.get("amountMinor") or "0"))
            if amt == 0:
                unbalanced.append({"entryId": entry_id, "reason": "zero_line_amount"})
            cnt, s = by_ccy.get(ccy, (0, 0))
            by_ccy[ccy] = (cnt + 1, s + amt)

            abs_val = abs(amt)
            if status == "posted":
                total_lines += 1
                abs_amounts.append(abs_val)
                if abs_val > 0 and abs_val % 10_000 == 0:
                    round_100 += 1
                if abs_val > 0 and abs_val % 100_000 == 0:
                    round_1000 += 1
                dup_buckets.setdefault((entry_date, acct_id, ccy, abs_val), []).append(entry_id)

        for ccy, (cnt, s) in by_ccy.items():
            if cnt < 2 or s != 0:
                unbalanced.append({"entryId": entry_id, "currency": ccy, "reason": "unbalanced_sum", "netMinor": str(s)})

    duplicates: list[dict[str, Any]] = []
    for (entry_date, acct_id, ccy, abs_val), entry_ids in sorted(dup_buckets.items()):
        distinct_entries = sorted(set(entry_ids))
        if len(distinct_entries) > 1:
            duplicates.append(
                {
                    "entryDate": entry_date,
                    "accountId": acct_id,
                    "currency": ccy,
                    "absAmountMinor": str(abs_val),
                    "entryIds": distinct_entries,
                    "occurrences": len(distinct_entries),
                }
            )

    ratio_100 = format((Decimal(round_100) / Decimal(total_lines)).quantize(QUANT_4, rounding=ROUND_HALF_UP), "f") if total_lines else "0.0000"
    ratio_1000 = format((Decimal(round_1000) / Decimal(total_lines)).quantize(QUANT_4, rounding=ROUND_HALF_UP), "f") if total_lines else "0.0000"

    balance_check = {
        "valid": len(unbalanced) == 0,
        "checkedEntries": len(entries),
        "unbalancedCount": len(unbalanced),
        "unbalancedEntries": unbalanced[:50],
    }
    round_amounts = {
        "postedLineCount": total_lines,
        "divisibleBy10000": round_100,
        "ratioDivisibleBy10000": ratio_100,
        "divisibleBy100000": round_1000,
        "ratioDivisibleBy100000": ratio_1000,
    }
    return balance_check, duplicates[:100], round_amounts, abs_amounts


def _benford_screen(abs_amounts: list[int]) -> dict[str, Any]:
    counts = {d: 0 for d in range(1, 10)}
    for val in abs_amounts:
        if val <= 0:
            continue
        first_digit = int(str(val)[0])
        if 1 <= first_digit <= 9:
            counts[first_digit] += 1

    n = sum(counts.values())
    digits_out: list[dict[str, Any]] = []
    if n < MIN_BENFORD_SAMPLE:
        for d in range(1, 10):
            obs = counts[d]
            digits_out.append({"digit": d, "observed": obs, "expectedPct": format((BENFORD_PROBS[d] * Decimal(100)).quantize(QUANT_3, rounding=ROUND_HALF_UP), "f")})
        return {
            "status": "insufficient_sample",
            "sampleSize": n,
            "expectedMinSample": MIN_BENFORD_SAMPLE,
            "chiSquare": None,
            "mad": None,
            "conformity": "insufficient_sample",
            "criticalValues": {"p05": "15.507", "p01": "20.090", "p001": "26.125"},
            "flagged": False,
            "significance": "none",
            "digits": digits_out,
        }

    chi2 = Decimal("0")
    abs_prop_diff = Decimal("0")
    n_dec = Decimal(n)
    for d in range(1, 10):
        obs = counts[d]
        exp_prop = BENFORD_PROBS[d]
        exp = n_dec * exp_prop
        diff = Decimal(obs) - exp
        chi2 += (diff * diff) / exp
        abs_prop_diff += abs((Decimal(obs) / n_dec) - exp_prop)
        digits_out.append(
            {
                "digit": d,
                "observed": obs,
                "expected": format(exp.quantize(QUANT_3, rounding=ROUND_HALF_UP), "f"),
                "observedPct": format(((Decimal(obs) / n_dec) * Decimal(100)).quantize(QUANT_3, rounding=ROUND_HALF_UP), "f"),
                "expectedPct": format((exp_prop * Decimal(100)).quantize(QUANT_3, rounding=ROUND_HALF_UP), "f"),
            }
        )

    mad_q = (abs_prop_diff / Decimal(9)).quantize(Decimal("0.0001"), rounding=ROUND_HALF_UP)
    if mad_q <= Decimal("0.006"):
        conformity = "close"
    elif mad_q <= Decimal("0.012"):
        conformity = "acceptable"
    elif mad_q <= Decimal("0.015"):
        conformity = "marginal"
    else:
        conformity = "nonconforming"

    chi2_q = chi2.quantize(QUANT_3, rounding=ROUND_HALF_UP)
    if chi2_q >= CHI2_P001:
        sig = "p<0.001"
    elif chi2_q >= CHI2_P01:
        sig = "p<0.01"
    elif chi2_q >= CHI2_P05:
        sig = "p<0.05"
    else:
        sig = "none"

    return {
        "status": "ok",
        "sampleSize": n,
        "expectedMinSample": MIN_BENFORD_SAMPLE,
        "chiSquare": format(chi2_q, "f"),
        "mad": format(mad_q, "f"),
        "conformity": conformity,
        "criticalValues": {"p05": "15.507", "p01": "20.090", "p001": "26.125"},
        "flagged": sig != "none",
        "significance": sig,
        "digits": digits_out,
    }


def run_forensics(payload: dict[str, Any]) -> dict[str, Any]:
    tenant_id = str(payload.get("tenantId") or "")
    entries = payload.get("entries")
    audit_events = payload.get("auditEvents")

    if not isinstance(entries, list):
        raise WorkerInputError("invalid_entries", "entries array is required")

    balance_check, duplicates, round_amounts, abs_amounts = _check_balance_and_anomalies(entries)
    benford = _benford_screen(abs_amounts)

    audit_chain: dict[str, Any] | None = None
    if isinstance(audit_events, list):
        audit_chain = verify_audit_chain(tenant_id, audit_events)

    return {
        "ok": True,
        "balanceCheck": balance_check,
        "auditChain": audit_chain,
        "benford": benford,
        "duplicates": duplicates,
        "duplicateCount": len(duplicates),
        "roundAmounts": round_amounts,
    }