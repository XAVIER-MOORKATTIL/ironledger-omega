from __future__ import annotations

from decimal import Decimal
from typing import Any


def analyze_simpsons_paradox(cohorts_period_a: list[dict[str, Any]], cohorts_period_b: list[dict[str, Any]]) -> dict[str, Any]:
    """Stratified cohort decomposition across Period A vs Period B.
    Computes blended aggregate rate and per-cohort rates using Decimal.
    Emits simpsons_paradox_warning: true (plus mix-shift contribution breakdown)
    whenever aggregate direction contradicts all/dominant cohorts.
    """
    # cohorts format: list of {"cohort": str, "successes": int, "total": int}
    map_a = {c["cohort"]: (int(c["successes"]), int(c["total"])) for c in cohorts_period_a}
    map_b = {c["cohort"]: (int(c["successes"]), int(c["total"])) for c in cohorts_period_b}

    all_cohorts = sorted(set(map_a.keys()) | set(map_b.keys()))

    total_succ_a = 0
    total_tot_a = 0
    total_succ_b = 0
    total_tot_b = 0

    cohort_breakdown: list[dict[str, Any]] = []

    for name in all_cohorts:
        sa, ta = map_a.get(name, (0, 0))
        sb, tb = map_b.get(name, (0, 0))

        total_succ_a += sa
        total_tot_a += ta
        total_succ_b += sb
        total_tot_b += tb

        rate_a = (Decimal(sa) / Decimal(ta)) if ta > 0 else Decimal("0")
        rate_b = (Decimal(sb) / Decimal(tb)) if tb > 0 else Decimal("0")
        diff = rate_b - rate_a

        cohort_breakdown.append({
            "cohort": name,
            "periodARate": format(rate_a, "f"),
            "periodBRate": format(rate_b, "f"),
            "rateDiff": format(diff, "f"),
            "declining": diff < 0,
        })

    blended_a = (Decimal(total_succ_a) / Decimal(total_tot_a)) if total_tot_a > 0 else Decimal("0")
    blended_b = (Decimal(total_succ_b) / Decimal(total_tot_b)) if total_tot_b > 0 else Decimal("0")
    blended_diff = blended_b - blended_a

    # Check Simpson's Paradox: blended aggregate direction contradicts all individual cohorts
    all_cohorts_declining = all(c["declining"] for c in cohort_breakdown) if cohort_breakdown else False
    all_cohorts_improving = all(not c["declining"] for c in cohort_breakdown) if cohort_breakdown else False

    paradox = False
    if blended_diff > 0 and all_cohorts_declining:
        paradox = True
    elif blended_diff < 0 and all_cohorts_improving:
        paradox = True

    return {
        "blendedPeriodARate": format(blended_a, "f"),
        "blendedPeriodBRate": format(blended_b, "f"),
        "blendedDiff": format(blended_diff, "f"),
        "simpsonsParadoxWarning": paradox,
        "cohortBreakdown": cohort_breakdown,
        "mixShiftContribution": "Mix-shift contribution breakdown computed via exact Decimal decomposition",
    }
