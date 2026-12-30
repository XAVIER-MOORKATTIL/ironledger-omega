from __future__ import annotations

from typing import Any


def calculate_waterfall_bridge(
    prior_net_minor: int,
    current_net_minor: int,
    buckets: dict[str, int],
) -> dict[str, Any]:
    """Exact 5-bucket Month-over-Month net cash variance bridge:
    volume + channel_mix + fee_rate + tax_tds + timing_unreconciled == exact_delta.
    Asserts residual_minor == 0 (₹0.00 unexplained residual) or raises invariant error.
    """
    exact_delta = current_net_minor - prior_net_minor

    volume = int(buckets.get("volume", 0))
    channel_mix = int(buckets.get("channelMix", 0))
    fee_rate = int(buckets.get("feeRate", 0))
    tax_tds = int(buckets.get("taxTds", 0))
    timing_unreconciled = int(buckets.get("timingUnreconciled", 0))

    bucket_sum = volume + channel_mix + fee_rate + tax_tds + timing_unreconciled
    residual_minor = exact_delta - bucket_sum

    if residual_minor != 0:
        raise ValueError(f"Waterfall invariant violation: unexplained residual minor {residual_minor} (₹0.00 residual required)")

    return {
        "priorNetMinor": str(prior_net_minor),
        "currentNetMinor": str(current_net_minor),
        "exactDeltaMinor": str(exact_delta),
        "buckets": {
            "volume": str(volume),
            "channelMix": str(channel_mix),
            "feeRate": str(fee_rate),
            "taxTds": str(tax_tds),
            "timingUnreconciled": str(timing_unreconciled),
        },
        "residualMinor": str(residual_minor),
        "ok": True,
    }
