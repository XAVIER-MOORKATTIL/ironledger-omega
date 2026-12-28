from __future__ import annotations

import csv
import io
from typing import Any

from .money import WorkerInputError

MAX_CSV_BYTES = 1_048_576
MAX_ROWS = 5000
MAX_COLS = 64


def read_csv_table(raw_bytes: bytes) -> tuple[list[str], list[tuple[int, list[str]]], list[dict[str, Any]]]:
    if len(raw_bytes) > MAX_CSV_BYTES:
        raise WorkerInputError("file_too_large", "CSV exceeds 1 MB limit")
    if b"\x00" in raw_bytes:
        raise WorkerInputError("invalid_encoding", "Binary or UTF-16 CSV rejected")
    try:
        text = raw_bytes.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise WorkerInputError("invalid_encoding", "CSV must be valid UTF-8") from exc

    reader = csv.reader(io.StringIO(text, newline=""))
    headers: list[str] | None = None
    rows: list[tuple[int, list[str]]] = []
    warnings: list[dict[str, Any]] = []

    for row_num, raw_row in enumerate(reader, start=1):
        if len(raw_row) > MAX_COLS:
            raise WorkerInputError("too_many_columns", f"Row {row_num} exceeds {MAX_COLS} columns")
        if all(cell.strip() == "" for cell in raw_row):
            continue
        if headers is None:
            headers = [cell.strip() for cell in raw_row]
            continue
        if len(rows) >= MAX_ROWS:
            raise WorkerInputError("too_many_rows", f"CSV exceeds {MAX_ROWS} data rows")
        rows.append((row_num, [cell.strip() for cell in raw_row]))

    if headers is None or not any(headers):
        raise WorkerInputError("empty_file", "CSV has no header row")
    return headers, rows, warnings