from __future__ import annotations

import hashlib
from decimal import Decimal
from typing import Any


class BloomFilter:
    """Compact low-RAM Bloom Filter using pure integer bit arrays."""
    def __init__(self, size_bits: int = 65536, num_hashes: int = 4) -> None:
        self.size_bits = size_bits
        self.num_hashes = num_hashes
        self.bit_array = 0  # Large integer bitmask

    def _hashes(self, item: str) -> list[int]:
        res = []
        h1 = int(hashlib.sha256(item.encode("utf-8")).hexdigest(), 16)
        h2 = int(hashlib.md5(item.encode("utf-8")).hexdigest(), 16)
        for i in range(self.num_hashes):
            val = (h1 + i * h2) % self.size_bits
            res.append(val)
        return res

    def add(self, item: str) -> None:
        for h in self._hashes(item):
            self.bit_array |= (1 << h)

    def __contains__(self, item: str) -> bool:
        for h in self._hashes(item):
            if not (self.bit_array & (1 << h)):
                return False
        return True


class CountMinSketch:
    """Count-Min Sketch using exact integer counters for heavy-hitter vendor pre-screening."""
    def __init__(self, width: int = 2048, depth: int = 5) -> None:
        self.width = width
        self.depth = depth
        self.table = [[0] * width for _ in range(depth)]

    def _hash(self, item: str, seed: int) -> int:
        raw = f"{seed}:{item}"
        h = int(hashlib.sha256(raw.encode("utf-8")).hexdigest(), 16)
        return h % self.width

    def add(self, item: str, count: int = 1) -> None:
        for d in range(self.depth):
            w = self._hash(item, d)
            self.table[d][w] += count

    def estimate(self, item: str) -> int:
        res = []
        for d in range(self.depth):
            w = self._hash(item, d)
            res.append(self.table[d][w])
        return min(res)


class HyperLogLog:
    """HyperLogLog cardinality estimator using pure integer bit-prefix + Decimal lookup constants."""
    def __init__(self, p: int = 10) -> None:
        self.p = p
        self.m = 1 << p
        self.registers = [0] * self.m
        # Alpha constant lookup based on m
        if self.m == 16:
            self.alpha = Decimal("0.673")
        elif self.m == 32:
            self.alpha = Decimal("0.697")
        elif self.m == 64:
            self.alpha = Decimal("0.709")
        else:
            self.alpha = Decimal("0.7213") / (Decimal("1") + Decimal("1.079") / Decimal(self.m))

    def _hash(self, item: str) -> int:
        return int(hashlib.sha256(item.encode("utf-8")).hexdigest(), 16)

    def add(self, item: str) -> None:
        x = self._hash(item)
        j = x & (self.m - 1)
        w = x >> self.p
        # count leading zeros + 1
        lz = 1
        while w > 0 and not (w & 1):
            lz += 1
            w >>= 1
        if lz > self.registers[j]:
            self.registers[j] = lz

    def estimate_cardinality(self) -> int:
        raw_sum = sum((Decimal("2") ** Decimal(-r) for r in self.registers), Decimal("0"))
        estimate = self.alpha * (Decimal(self.m) ** Decimal("2")) / raw_sum
        return int(estimate)


def pre_screen_utr_duplicates(utr_list: list[str]) -> dict[str, Any]:
    """Pre-screens high-volume UTR duplicates using BloomFilter & streaming analytics.
    Contract reminder: Final drops require exact DB confirmation (zero false-positive money loss).
    """
    bf = BloomFilter()
    cms = CountMinSketch()
    candidate_duplicates: list[str] = []

    for utr in utr_list:
        if utr in bf:
            candidate_duplicates.append(utr)
        else:
            bf.add(utr)
        cms.add(utr)

    return {
        "candidate_duplicates": candidate_duplicates,
        "contractReminder": "Final drops require exact DB confirmation (zero false-positive money loss)",
        "screenedCount": len(utr_list),
        "duplicateCount": len(candidate_duplicates),
    }
