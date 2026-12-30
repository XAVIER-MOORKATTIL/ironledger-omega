from __future__ import annotations

from decimal import Decimal
from typing import Any


def calculate_median(values: list[int]) -> Decimal:
    if not values:
        return Decimal("0")
    s = sorted(values)
    n = len(s)
    if n % 2 == 1:
        return Decimal(s[n // 2])
    else:
        return Decimal(s[n // 2 - 1] + s[n // 2]) / Decimal(2)


def calculate_iqr_fences(values: list[int]) -> tuple[Decimal, Decimal, Decimal, Decimal]:
    """Calculate Q1, Q3, IQR, and Tukey fences (Q1 - 1.5*IQR, Q3 + 1.5*IQR)."""
    if not values:
        return Decimal("0"), Decimal("0"), Decimal("0"), Decimal("0")
    s = sorted(values)
    n = len(s)
    q1 = calculate_median(s[:n // 2])
    q3 = calculate_median(s[(n + 1) // 2:])
    iqr = q3 - q1
    lower_fence = q1 - Decimal("1.5") * iqr
    upper_fence = q3 + Decimal("1.5") * iqr
    return q1, q3, lower_fence, upper_fence


def robust_outlier_detection(amounts_minor: list[int]) -> dict[str, Any]:
    """Exact Decimal Median, MAD, Modified Z-Score, and Tukey IQR fences."""
    if not amounts_minor:
        return {
            "medianMinor": "0",
            "madMinor": "0",
            "q1Minor": "0",
            "q3Minor": "0",
            "lowerFenceMinor": "0",
            "upperFenceMinor": "0",
            "outliers": [],
        }

    median = calculate_median(amounts_minor)
    # MAD = median of abs(x - median)
    abs_devs = [int(abs(Decimal(x) - median)) for x in amounts_minor]
    mad = calculate_median(abs_devs)

    q1, q3, lower_fence, upper_fence = calculate_iqr_fences(amounts_minor)

    outliers: list[dict[str, Any]] = []
    for idx, amt in enumerate(amounts_minor):
        dec_amt = Decimal(amt)
        # Modified Z-score = 0.6745 * (x - median) / MAD (if MAD > 0)
        mod_z = (Decimal("0.6745") * (dec_amt - median) / mad) if mad > 0 else Decimal("0")
        is_iqr_outlier = dec_amt < lower_fence or dec_amt > upper_fence
        is_mod_z_outlier = abs(mod_z) > Decimal("3.5")

        if is_iqr_outlier or is_mod_z_outlier:
            outliers.append({
                "index": idx,
                "amountMinor": str(amt),
                "modifiedZScore": format(mod_z, "f"),
                "iqrOutlier": is_iqr_outlier,
                "modifiedZOutlier": is_mod_z_outlier,
            })

    return {
        "medianMinor": format(median, "f"),
        "madMinor": format(mad, "f"),
        "q1Minor": format(q1, "f"),
        "q3Minor": format(q3, "f"),
        "lowerFenceMinor": format(lower_fence, "f"),
        "upperFenceMinor": format(upper_fence, "f"),
        "outlierCount": len(outliers),
        "outliers": outliers,
    }
