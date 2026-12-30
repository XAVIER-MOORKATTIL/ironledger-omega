from __future__ import annotations

from typing import Any


def tarjan_scc(graph: dict[str, list[str]]) -> list[list[str]]:
    """Iterative Tarjan's Strongly Connected Components algorithm (O(V+E)).
    Guarantees no recursion-depth crashes on deep graphs (e.g. 10k nodes).
    """
    index_counter = 0
    stack: list[str] = []
    lowlink: dict[str, int] = {}
    index: dict[str, int] = {}
    on_stack: set[str] = set()
    sccs: list[list[str]] = []

    nodes = list(graph.keys())
    for n in nodes:
        if n not in index:
            # Iterative DFS using explicit call stack frames: (node, neighbor_iter, state)
            # state 0: initial visit, state 1: after visiting a child
            call_stack: list[tuple[str, Any, int]] = [(n, iter(graph.get(n, [])), 0)]
            index[n] = index_counter
            lowlink[n] = index_counter
            index_counter += 1
            stack.append(n)
            on_stack.add(n)

            while call_stack:
                curr, neighbors_it, state = call_stack[-1]
                advanced = False
                for w in neighbors_it:
                    if w not in index:
                        index[w] = index_counter
                        lowlink[w] = index_counter
                        index_counter += 1
                        stack.append(w)
                        on_stack.add(w)
                        call_stack[-1] = (curr, neighbors_it, 1)
                        call_stack.append((w, iter(graph.get(w, [])), 0))
                        advanced = True
                        break
                    elif w in on_stack:
                        if index[w] < lowlink[curr]:
                        
                            lowlink[curr] = index[w]
                if advanced:
                    continue

                # Finished exploring curr's children
                if len(call_stack) > 1:
                    parent, _, _ = call_stack[-2]
                    if lowlink[curr] < lowlink[parent]:
                        lowlink[parent] = lowlink[curr]

                call_stack.pop()

                if lowlink[curr] == index[curr]:
                    scc: list[str] = []
                    while True:
                        w = stack.pop()
                        on_stack.remove(w)
                        scc.append(w)
                        if w == curr:
                            break
                    sccs.append(scc)

    return sccs


def enumerate_cycles(graph: dict[str, list[str]], max_length: int = 5, max_cycles: int = 1000) -> list[list[str]]:
    """Enumerate cycles up to max_length for circular wash-trading / shell-entity detection."""
    cycles: list[list[str]] = []
    seen_signatures: set[tuple[str, ...]] = set()

    def dfs(start: str, curr: str, path: list[str]) -> None:
        if len(cycles) >= max_cycles:
            return
        for neighbor in graph.get(curr, []):
            if neighbor == start and len(path) >= 2:
                canonical = tuple(sorted(path))
                if canonical not in seen_signatures:
                    seen_signatures.add(canonical)
                    cycles.append(list(path))
            elif neighbor not in path and len(path) < max_length:
                path.append(neighbor)
                dfs(start, neighbor, path)
                path.pop()

    for start_node in graph:
        if len(cycles) >= max_cycles:
            break
        dfs(start_node, start_node, [start_node])

    return cycles
