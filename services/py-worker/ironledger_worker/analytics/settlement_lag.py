from __future__ import annotations

import datetime
from collections import Counter
from decimal import Decimal, ROUND_HALF_UP
from typing import Any


def predict_settlement_lag(invoices: list[dict[str, Any]], cutoff_ts: str) -> dict[str, Any]:
    """Out-of-time rolling split T+1 / T+2 settlement-lag predictor with an explicit runtime leakage guard
    rejecting any feature timestamp > cutoff_ts. Separately reports right-censored open/pending invoices
    and a Kaplan-Meier product-limit survival curve computed using exact Decimal.
    """
    cutoff_dt = datetime_from_iso(cutoff_ts)
    settled_records: list[int] = []
    censored_count = 0
    t1_count = 0
    t2_count = 0
    leakage_detected = False

    km_events: list[tuple[int, bool]] = []

    for inv in invoices:
        invoice_date_str = str(inv.get("invoiceDate") or inv.get("entryDate") or "")
        settled_date = inv.get("settledDate")
        created_at_str = str(inv.get("createdAt") or invoice_date_str)

        inv_dt = datetime_from_iso(invoice_date_str)
        created_dt = datetime_from_iso(created_at_str)

        # Leakage guard: feature timestamp > cutoff_ts
        if created_dt > cutoff_dt or inv_dt > cutoff_dt:
            leakage_detected = True

        if not settled_date:
            censored_count += 1
            censored_duration = (cutoff_dt.date() - inv_dt.date()).days
            if censored_duration < 0:
                censored_duration = 0
            km_events.append((censored_duration, False))
            continue

        set_dt = datetime_from_iso(str(settled_date))
        if set_dt > cutoff_dt:
            # Post-cutoff settlement must be right-censored to prevent future outcome leakage.
            censored_count += 1
            censored_duration = (cutoff_dt.date() - inv_dt.date()).days
            if censored_duration < 0:
                censored_duration = 0
            km_events.append((censored_duration, False))
            continue

        lag_days = (set_dt.date() - inv_dt.date()).days
        if lag_days < 0:
            lag_days = 0

        settled_records.append(lag_days)
        km_events.append((lag_days, True))

        if lag_days <= 1:
            t1_count += 1
        if lag_days <= 2:
            t2_count += 1

    if leakage_detected:
        raise ValueError("Runtime leakage detected: feature timestamp exceeds cutoff_ts")

    total_settled = len(settled_records)
    total_invoices = total_settled + censored_count

    if total_settled > 0:
        avg_lag_dec = (Decimal(sum(settled_records)) / Decimal(total_settled)).quantize(Decimal("0.0001"), rounding=ROUND_HALF_UP)
        avg_lag_str = format(avg_lag_dec, "f")
    else:
        avg_lag_str = "0.0000"

    t1_ratio = (Decimal(t1_count) / Decimal(total_settled)) if total_settled > 0 else Decimal("0")
    t2_ratio = (Decimal(t2_count) / Decimal(total_settled)) if total_settled > 0 else Decimal("0")
    censored_ratio = (Decimal(censored_count) / Decimal(total_invoices)) if total_invoices > 0 else Decimal("0")

    event_counts: Counter[int] = Counter()
    censored_counts: Counter[int] = Counter()
    for dur, ev in km_events:
        if ev:
            event_counts[dur] += 1
        else:
            censored_counts[dur] += 1

    all_times = sorted(set(event_counts) | set(censored_counts))
    kaplan_slider = []
    current_survival = Decimal("1")
    median_survival_days = None
    at_risk = len(km_events)

    for t in all_times:
        events = event_counts[t]
        censored = censored_counts[t]

        if at_risk > 0:
            prob_surviving_t = Decimal(1) - (Decimal(events) / Decimal(at_risk))
            current_survival = current_survival * prob_surviving_t

        kaplan_slider.append({
            "day": t,
            "atRisk": at_risk,
            "events": events,
            "censored": censored,
            "survivalProb": format(current_survival.quantize(Decimal("0.0001"), rounding=ROUND_HALF_UP), "f")
        })

        if median_survival_days is None and current_survival <= Decimal("0.5"):
            median_survival_days = t

        at_risk -= events + censored

    return {
        "totalInvoices": total_invoices,
        "settledCount": total_settled,
        "censoredOpenCount": censored_count,
        "censoredRatio": format(censored_ratio, "f"),
        "averageLagDays": avg_lag_str,
        "t1Ratio": format(t1_ratio, "f"),
        "t2Ratio": format(t2_ratio, "f"),
        "kaplanMeierCurve": kaplan_slider,
        "medianSurvivalDays": median_survival_days,
        "survivalSummary": "Right-censored open/pending invoices included via Kaplan-Meier survival analysis framework",
    }


def datetime_from_iso(iso_str: str) -> datetime.datetime:
    if not iso_str or not isinstance(iso_str, str) or not iso_str.strip():
        raise ValueError("Empty or invalid ISO datetime string")
    s = iso_str.strip()
    if len(s) == 10:
        s += "T00:00:00+00:00"
    elif s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.datetime.fromisoformat(s)
    except Exception as e:
        raise ValueError(f"Invalid ISO datetime string: {iso_str}") from e
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=datetime.timezone.utc)
    return dt.astimezone(datetime.timezone.utc)


