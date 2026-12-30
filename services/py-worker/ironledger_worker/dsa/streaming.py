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
    bf = BloomFilter.for_capacity(len(utr_list))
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
