from __future__ import annotations

from typing import Any


class AhoCorasickNode:
    def __init__(self) -> None:
        self.children: dict[str, AhoCorasickNode] = {}
        self.fail: AhoCorasickNode | None = None
        self.outputs: list[str] = []


class AhoCorasick:
    """Pure-Python Aho-Corasick automaton for rapid substring matching."""
    def __init__(self, keywords: list[str]) -> None:
        self.root = AhoCorasickNode()
        for kw in keywords:
            self._insert(kw)
        self._build_fail_transitions()

    def _insert(self, word: str) -> None:
        curr = self.root
        for char in word:
            if char not in curr.children:
                curr.children[char] = AhoCorasickNode()
            curr = curr.children[char]
        curr.outputs.append(word)

    def _build_fail_transitions(self) -> None:
        queue: list[AhoCorasickNode] = []
        for child in self.root.children.values():
            child.fail = self.root
            queue.append(child)

        while queue:
            curr = queue.pop(0)
            for char, child in curr.children.items():
                fail_node = curr.fail
                while fail_node and char not in fail_node.children:
                    fail_node = fail_node.fail
                child.fail = fail_node.children[char] if fail_node and char in fail_node.children else self.root
                child.outputs.extend(child.fail.outputs)
                queue.append(child)

    def search(self, text: str) -> list[str]:
        curr = self.root
        matches: set[str] = set()
        for char in text:
            while curr and char not in curr.children:
                curr = curr.fail
            curr = curr.children[char] if curr and char in curr.children else self.root
            for out in curr.outputs:
                matches.add(out)
        return list(matches)


def levenshtein_distance(s1: str, s2: str, max_distance: int = 3) -> int:
    """Bounded Levenshtein distance."""
    if len(s1) > len(s2):
        s1, s2 = s2, s1
    if len(s2) - len(s1) > max_distance:
        return max_distance + 1

    previous_row = list(range(len(s2) + 1))
    for i, c1 in enumerate(s1):
        current_row = [i + 1]
        min_in_row = current_row[0]
        for j, c2 in enumerate(s2):
            insertions = previous_row[j + 1] + 1
            deletions = current_row[j] + 1
            substitutions = previous_row[j] + (c1 != c2)
            val = min(insertions, deletions, substitutions)
            current_row.append(val)
            if val < min_in_row:
                min_in_row = val
        if min_in_row > max_distance:
            return max_distance + 1
        previous_row = current_row
    return previous_row[-1]


def match_bank_narration(narration: str, vendors: list[str], max_dist: int = 3) -> list[dict[str, Any]]:
    """Matches cryptic bank narrations against vendor names using AC automaton + pigeonhole-prefiltered bounded Levenshtein."""
    ac = AhoCorasick(vendors)
    ac_hit_set = set(ac.search(narration))

    n_len = len(narration)
    chunks: list[str] = []
    if max_dist >= 0 and n_len >= (max_dist + 1) * 2:
        parts = max_dist + 1
        q, r = divmod(n_len, parts)
        pos = 0
        for i in range(parts):
            size = q + (1 if i < r else 0)
            chunks.append(narration[pos : pos + size])
            pos += size

    results: list[dict[str, Any]] = []
    for v in vendors:
        is_exact = v in ac_hit_set
        if is_exact:
            dist = levenshtein_distance(narration, v, max_dist) if abs(len(v) - n_len) <= max_dist else max_dist + 1
            results.append({
                "vendor": v,
                "levenshteinDistance": dist,
                "exactSubstringMatch": True,
            })
            continue
        if abs(len(v) - n_len) > max_dist:
            continue
        if chunks and not any(ch in v for ch in chunks):
            continue
        dist = levenshtein_distance(narration, v, max_dist)
        if dist <= max_dist:
            results.append({
                "vendor": v,
                "levenshteinDistance": dist,
                "exactSubstringMatch": False,
            })

    results.sort(key=lambda x: (not x["exactSubstringMatch"], x["levenshteinDistance"]))
    return results
