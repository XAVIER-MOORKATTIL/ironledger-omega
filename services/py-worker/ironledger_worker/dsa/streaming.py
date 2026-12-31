from __future__ import annotations

import hashlib
from decimal import Decimal
from typing import Any


class BloomFilter:
    """Compact low-RAM Bloom Filter backed by an in-place bytearray bitset."""
    def __init__(self, size_bits: int = 65536, num_hashes: int = 4) -> None:
        self.size_bits = max(1, int(size_bits))
        self.num_hashes = max(1, int(num_hashes))
        self.bit_array = bytearray((self.size_bits + 7) // 8)

    @classmethod
    def for_capacity(cls, expected_items: int, min_bits: int = 65536, max_bits: int = 67_108_864) -> BloomFilter:
        # 12 bits/item with 7 hashes yields ~0.33% peak false-positive rate using pure integer sizing.
        target = max(expected_items, 1) * 12
        size_bits = max(min_bits, min(target, max_bits))
        return cls(size_bits=size_bits, num_hashes=7)

    def _hashes(self, item: str) -> list[int]:
        digest = hashlib.blake2b(item.encode("utf-8"), digest_size=16).digest()
        h1 = int.from_bytes(digest[:8], "little")
        h2 = int.from_bytes(digest[8:], "little") | 1
        m = self.size_bits
        return [(h1 + i * h2) % m for i in range(self.num_hashes)]

    def add(self, item: str) -> None:
        bits = self.bit_array
        for h in self._hashes(item):
            bits[h >> 3] |= 1 << (h & 7)

    def __contains__(self, item: str) -> bool:
        bits = self.bit_array
        for h in self._hashes(item):
            if not (bits[h >> 3] & (1 << (h & 7))):
                return False
        return True


class CountMinSketch:
    """Count-Min Sketch using exact integer counters for heavy-hitter vendor pre-screening."""
    def __init__(self, width: int = 2048, depth: int = 5) -> None:
        self.width = width
        self.depth = depth
        self.table = [[0] * width for _ in range(depth)]

    def _indices(self, item: str) -> list[int]:
        digest = hashlib.blake2b(item.encode("utf-8"), digest_size=16).digest()
        h1 = int.from_bytes(digest[:8], "little")
        h2 = int.from_bytes(digest[8:], "little") | 1
        w = self.width
        return [(h1 + d * h2) % w for d in range(self.depth)]

    def add(self, item: str, count: int = 1) -> None:
        for d, w in enumerate(self._indices(item)):
            self.table[d][w] += count

    def estimate(self, item: str) -> int:
        return min(self.table[d][w] for d, w in enumerate(self._indices(item)))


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
        # count trailing zeros + 1 (equivalent geometric distribution on uniform hash)
        lz = (w & -w).bit_length() if w > 0 else 1
        if lz > self.registers[j]:
            self.registers[j] = lz

    def estimate_cardinality(self) -> int:
        raw_sum = sum((Decimal("2") ** Decimal(-r) for r in self.registers), Decimal("0"))
        estimate = self.alpha * (Decimal(self.m) ** Decimal("2")) / raw_sum
        return int(estimate)


def pre_screen_utr_duplicates(utr_list: list[str]) -> dict[str, Any]:
    """Pre-screens high-volume UTR duplicates using BloomFilter, CountMinSketch, and HyperLogLog.
    Contract reminder: Final drops require exact DB confirmation (zero false-positive money loss).
    """
    n_items = len(utr_list)
    bf = BloomFilter.for_capacity(n_items)
    cms_width = min(65536, max(2048, 1 << (max(1, n_items // 4) - 1).bit_length()))
    cms = CountMinSketch(width=cms_width, depth=5)
    hll = HyperLogLog(p=10)
    candidate_duplicates: list[str] = []
    heavy_candidates: dict[str, int] = {}
    max_est_freq = 0

    m = bf.size_bits
    k = bf.num_hashes
    bits = bf.bit_array
    w = cms.width
    d_count = cms.depth
    table = cms.table
    hll_mask = hll.m - 1
    hll_p = hll.p
    regs = hll.registers

    for utr in utr_list:
        digest = hashlib.blake2b(utr.encode("utf-8"), digest_size=16).digest()
        h1 = int.from_bytes(digest[:8], "little")
        h2 = int.from_bytes(digest[8:], "little") | 1

        seen = True
        for i in range(k):
            pos = (h1 + i * h2) % m
            if not (bits[pos >> 3] & (1 << (pos & 7))):
                seen = False
                break
        if seen:
            candidate_duplicates.append(utr)
        else:
            for i in range(k):
                pos = (h1 + i * h2) % m
                bits[pos >> 3] |= 1 << (pos & 7)

        min_est = 0
        for row_idx in range(d_count):
            col_idx = (h1 + row_idx * h2) % w
            val = table[row_idx][col_idx] + 1
            table[row_idx][col_idx] = val
            if row_idx == 0 or val < min_est:
                min_est = val

        if min_est > max_est_freq:
            max_est_freq = min_est
        if min_est >= 3:
            if utr in heavy_candidates:
                heavy_candidates[utr] = min_est
            elif len(heavy_candidates) < 64:
                heavy_candidates[utr] = min_est
            else:
                smallest_key = min(heavy_candidates, key=lambda key_u: heavy_candidates[key_u])
                if min_est > heavy_candidates[smallest_key]:
                    del heavy_candidates[smallest_key]
                    heavy_candidates[utr] = min_est

        # Use untouched h1 for bucket index and upper bits of h2 (above bit 0 | 1) for trailing-zero run
        j = h1 & hll_mask
        tail = h2 >> hll_p
        lz = (tail & -tail).bit_length() if tail > 0 else 1
        if lz > regs[j]:
            regs[j] = lz

    if n_items == 0:
        est_unique = 0
    else:
        raw_est = Decimal(hll.estimate_cardinality())
        zero_regs = regs.count(0)
        hll_m = Decimal(hll.m)
        if zero_regs > 0 and raw_est <= (Decimal("5") * hll_m) / Decimal("2"):
            est_unique = int(hll_m * (hll_m / Decimal(zero_regs)).ln())
        else:
            est_unique = int(raw_est)

    heavy_hitters = [
        {"utr": u, "estimatedCount": c}
        for u, c in sorted(heavy_candidates.items(), key=lambda kv: (-kv[1], kv[0]))
    ]

    return {
        "candidate_duplicates": candidate_duplicates,
        "contractReminder": "Final drops require exact DB confirmation (zero false-positive money loss)",
        "screenedCount": n_items,
        "duplicateCount": len(candidate_duplicates),
        "estimatedUniqueCount": est_unique,
        "maxEstimatedFrequency": max_est_freq,
        "heavyHitters": heavy_hitters,
    }
