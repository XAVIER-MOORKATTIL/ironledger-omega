from __future__ import annotations

import hashlib
from typing import Any


def hash_leaf(data: bytes) -> str:
    # Domain separation prefix \x00 for leaves
    return hashlib.sha256(b"\x00" + data).hexdigest()


def hash_internal(left: str, right: str) -> str:
    # Domain separation prefix \x01 for internal nodes
    left_bytes = bytes.fromhex(left)
    right_bytes = bytes.fromhex(right)
    return hashlib.sha256(b"\x01" + left_bytes + right_bytes).hexdigest()


class MerkleTree:
    """Canonical SHA-256 Merkle Tree with domain-separated leaf/internal prefixes and explicit odd-leaf handling."""
    def __init__(self, items: list[str]) -> None:
        self.items = items
        self.leaves = [hash_leaf(item.encode("utf-8")) for item in items]
        self.levels = self._build_tree(self.leaves)

    def _build_tree(self, current_level: list[str]) -> list[list[str]]:
        if not current_level:
            return [[hash_leaf(b"")]]
        levels = [current_level]
        while len(current_level) > 1:
            next_level: list[str] = []
            for i in range(0, len(current_level), 2):
                left = current_level[i]
                if i + 1 < len(current_level):
                    right = current_level[i + 1]
                else:
                    # Explicit odd-leaf handling: duplicate last leaf
                    right = left
                next_level.append(hash_internal(left, right))
            levels.append(next_level)
            current_level = next_level
        return levels

    def get_root(self) -> str:
        if not self.levels or not self.levels[-1]:
            return hash_leaf(b"")
        return self.levels[-1][0]

    def get_proof(self, index: int) -> list[tuple[str, str]]:
        """Generate O(log n) inclusion proof: list of (position ('left' or 'right'), sibling_hash)."""
        if index < 0 or index >= len(self.items):
            raise IndexError("Index out of range for Merkle proof")
        proof: list[tuple[str, str]] = []
        idx = index
        for level in range(len(self.levels) - 1):
            level_nodes = self.levels[level]
            is_right = (idx % 2 == 1)
            sibling_idx = idx - 1 if is_right else idx + 1
            if sibling_idx < len(level_nodes):
                sibling_hash = level_nodes[sibling_idx]
            else:
                sibling_hash = level_nodes[idx]  # odd leaf duplicate
            pos = "left" if is_right else "right"
            proof.append((pos, sibling_hash))
            idx //= 2
        return proof


def verify_merkle_proof(item: str, proof: list[tuple[str, str]], root: str) -> bool:
    """Stateless verifier function for Merkle inclusion proofs."""
    computed_hash = hash_leaf(item.encode("utf-8"))
    for pos, sibling in proof:
        if pos == "left":
            computed_hash = hash_internal(sibling, computed_hash)
        else:
            computed_hash = hash_internal(computed_hash, sibling)
    return computed_hash == root
