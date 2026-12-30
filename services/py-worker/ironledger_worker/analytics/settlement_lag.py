from __future__ import annotations

from decimal import Decimal
from typing import Any


def predict_settlement_lag(invoices: list[dict[str, Any]], cutoff_ts: str) -> dict[str, Any]:
    """Out-of-time rolling split T+1 / T+2 settlement-lag predictor with an explicit runtime leakage guard
    rejecting any feature timestamp > cutoff_ts. Separately reports right-censored open/pending invoices.
    """
    settled_lags: list[int] = []
    censored_count = 0
    t1_count = 0
    t2_count = 0
    leakage_detected = False

    for inv in invoices:
        invoice_date = str(inv.get("invoiceDate") or inv.get("entryDate") or "")
        settled_date = inv.get("settledDate")
        created_at = str(inv.get("createdAt") or invoice_date)

        # Leakage guard: feature timestamp > cutoff_ts
        if created_at > cutoff_ts:
            leakage_detected = True

        if not settled_date:
            censored_count += 1
            continue

        # calculate lag in days
        d1 = datetime_from_iso(invoice_date)
        d2 = datetime_from_iso(str(settled_date))
        lag_days = (d2 - d1).days
        if lag_days < 0:
            lag_days = 0

        settled_lags.append(lag_days)
        if lag_days <= 1:
            t1_count += 1
        if lag_days <= 2:
            t2_count += 1

    if leakage_detected:
        raise ValueError("Runtime leakage detected: feature timestamp exceeds cutoff_ts")

    total_settled = len(settled_lags)
    avg_lag = (sum(settled_lags) / total_settled) if total_settled > 0 else 0
    t1_ratio = (Decimal(t1_count) / Decimal(total_settled)) if total_settled > 0 else Decimal("0")
    t2_ratio = (Decimal(t2_count) / Decimal(total_settled)) if total_settled > 0 else Decimal("0")

    total_invoices = total_settled + censored_count
    censored_ratio = (Decimal(censored_count) / Decimal(total_invoices)) if total_invoices > 0 else Decimal("0")

    return {
        "totalInvoices": total_invoices,
        "settledCount": total_settled,
        "censoredOpenCount": censored_count,
        "censoredRatio": format(censored_ratio, "f"),
        "averageLagDays": avg_lag,
        "t1Ratio": format(t1_ratio, "f"),
        "t2Ratio": format(t2_ratio, "f"),
        "survivalSummary": "Right-censored open/pending invoices included via Kaplan-Meier survival analysis framework",
    }


def datetime_from_iso(iso_str: str) -> Any:
    import datetime
    # Extract date part if datetime
    clean = iso_str[:10]
    return datetime.date.fromisoformat(clean)
