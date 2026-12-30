from __future__ import annotations

from bisect import bisect_left
from typing import Any


def reconcile_split_settlement(
    target_minor: int,
    invoices: list[dict[str, Any]],
    tolerance_minor: int = 0,
    max_nodes: int = 100_000,
) -> dict[str, Any]:
    """Split-settlement reconciliation: find a subset of invoices (each can be applied with fee/TDS adjustments or exact matching)
    summing to target_minor within tolerance_minor using meet-in-the-middle or pruned branch-and-bound.
    All computations in exact integer minor units.
    """
    n = len(invoices)
    if n == 0:
        return {"matched": False, "selectedInvoiceIds": [], "sumMinor": "0", "diffMinor": str(target_minor)}

    # Extract invoice amounts (net amount minor)
    inv_amounts: list[tuple[str, int]] = []
    for inv in invoices:
        inv_id = str(inv.get("invoiceId") or inv.get("id") or "")
        amt = int(inv.get("amountMinor") or 0)
        inv_amounts.append((inv_id, amt))

    # Meet-in-the-middle for n <= 28
    if n <= 28:
        mid = n // 2
        left = inv_amounts[:mid]
        right = inv_amounts[mid:]

        # Generate all sums for left
        left_sums: dict[int, int] = {}
        sz_l = len(left)
        for i in range(1 << sz_l):
            s = 0
            mask = 0
            for j in range(sz_l):
                if (i >> j) & 1:
                    s += left[j][1]
                    mask |= (1 << j)
            left_sums[s] = mask

        left_keys = sorted(left_sums) if tolerance_minor > 0 else []

        # Check right combinations in O(1) (exact) or O(log 2^(n/2)) (tolerance > 0)
        sz_r = len(right)
        nodes_checked = 0
        for i in range(1 << sz_r):
            nodes_checked += 1
            if nodes_checked > max_nodes:
                break
            s_r = 0
            mask_r = 0
            for j in range(sz_r):
                if (i >> j) & 1:
                    s_r += right[j][1]
                    mask_r |= (1 << j)

            needed = target_minor - s_r
            cand_s: int | None = None
            mask_l: int | None = None
            if tolerance_minor == 0:
                hit_mask = left_sums.get(needed)
                if hit_mask is not None:
                    cand_s = needed
                    mask_l = hit_mask
            else:
                pos = bisect_left(left_keys, needed - tolerance_minor)
                if pos < len(left_keys) and left_keys[pos] <= needed + tolerance_minor:
                    cand_s = left_keys[pos]
                    mask_l = left_sums[cand_s]

            if cand_s is not None and mask_l is not None:
                selected_ids: list[str] = []
                for j in range(sz_l):
                    if (mask_l >> j) & 1:
                        selected_ids.append(left[j][0])
                for j in range(sz_r):
                    if (mask_r >> j) & 1:
                        selected_ids.append(right[j][0])
                total_sum = cand_s + s_r
                return {
                    "matched": True,
                    "selectedInvoiceIds": selected_ids,
                    "sumMinor": str(total_sum),
                    "diffMinor": str(total_sum - target_minor),
                    "nodesChecked": nodes_checked,
                }

    # Fallback / branch and bound for larger n or if meet-in-the-middle didn't hit exact tolerance
    best_diff = abs(target_minor)
    best_combo: list[str] = []
    best_sum = 0
    nodes = 0
    rem_pos = [0] * (n + 1)
    rem_neg = [0] * (n + 1)
    for k in range(n - 1, -1, -1):
        amt_k = inv_amounts[k][1]
        rem_pos[k] = rem_pos[k + 1] + (amt_k if amt_k > 0 else 0)
        rem_neg[k] = rem_neg[k + 1] + (amt_k if amt_k < 0 else 0)

    def backtrack(idx: int, current_sum: int, current_ids: list[str]) -> bool:
        nonlocal best_diff, best_combo, best_sum, nodes
        nodes += 1
        if nodes > max_nodes:
            return True  # stop search

        diff = abs(current_sum - target_minor)
        if diff <= tolerance_minor:
            best_diff = diff
            best_combo = list(current_ids)
            best_sum = current_sum
            return True  # exact match found

        if diff < best_diff:
            best_diff = diff
            best_combo = list(current_ids)
            best_sum = current_sum

        if idx >= len(inv_amounts):
            return False

        # Prune if remaining positive/negative bounds cannot beat best_diff
        if current_sum + rem_pos[idx] < target_minor - best_diff:
            return False
        if current_sum + rem_neg[idx] > target_minor + best_diff:
            return False
        inv_id, amt = inv_amounts[idx]

        # Try including
        current_ids.append(inv_id)
        if backtrack(idx + 1, current_sum + amt, current_ids):
            return True
        current_ids.pop()

        # Try excluding
        if backtrack(idx + 1, current_sum, current_ids):
            return True

        return False

    backtrack(0, 0, [])

    return {
        "matched": best_diff <= tolerance_minor,
        "selectedInvoiceIds": best_combo,
        "sumMinor": str(best_sum),
        "diffMinor": str(best_sum - target_minor),
        "nodesChecked": nodes,
    }
