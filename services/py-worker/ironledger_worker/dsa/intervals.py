from __future__ import annotations

import bisect
from typing import Any


def detect_interval_overlaps(intervals: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """O(n log n) sweep-line overlap detector for payout windows/fiscal locks."""
    events: list[tuple[str, int, str, dict[str, Any]]] = []
    for item in intervals:
        start = str(item.get("start") or item.get("startDate") or "")
        end = str(item.get("end") or item.get("endDate") or "")
        item_id = str(item.get("id") or item.get("windowId") or "")
        meta = item

        events.append((start, 1, item_id, meta))
        events.append((end, -1, item_id, meta))

    # Sort events by date/time string. If timestamps are equal, process end (-1) before start (+1) or vice versa depending on overlap definition.
    events.sort(key=lambda x: (x[0], -x[1]))

    active: set[str] = set()
    overlaps: list[dict[str, Any]] = []

    for ts, typ, item_id, meta in events:
        if typ == 1:
            if active:
                overlaps.append({
                    "timestamp": ts,
                    "activeItemIds": list(active),
                    "conflictingId": item_id,
                })
            active.add(item_id)
        else:
            active.discard(item_id)

    return overlaps


class EffectiveDateLookup:
    """Binary-searched effective-date lookup structure for historical tax/fee rates."""
    def __init__(self, rates: list[tuple[str, Any]]) -> None:
        # rates: list of (effective_date_iso, rate_value) sorted by date
        self.sorted_rates = sorted(rates, key=lambda x: x[0])
        self.dates = [r[0] for r in self.sorted_rates]
        self.values = [r[1] for r in self.sorted_rates]

    def lookup(self, date_iso: str) -> Any:
        idx = bisect.bisect_right(self.dates, date_iso) - 1
        if idx < 0:
            return None
        return self.values[idx]
