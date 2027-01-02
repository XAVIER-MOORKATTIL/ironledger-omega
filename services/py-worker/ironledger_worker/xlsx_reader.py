from __future__ import annotations

import datetime
import io
import posixpath
import re
import xml.etree.ElementTree as ET
import zipfile
from decimal import Decimal, InvalidOperation, ROUND_FLOOR
from typing import Any

from .money import WorkerInputError

MAX_XLSX_BYTES = 1_048_576
MAX_ZIP_ENTRIES = 100
MAX_ENTRY_UNCOMPRESSED = 4_194_304
MAX_TOTAL_UNCOMPRESSED = 10_485_760
MAX_COMPRESSION_RATIO = 100
MAX_ROWS = 5000
MAX_COLS = 64

CELL_REF_RE = re.compile(r"^([A-Za-z]{1,3})(\d+)$")
XML_ENCODING_RE = re.compile(rb'encoding\s*=\s*["\']([^"\']+)["\']', re.IGNORECASE)
ALLOWED_ENCODINGS = frozenset({b"utf-8", b"utf8", b"us-ascii", b"ascii"})

# Standard OOXML date/time number format IDs
BUILTIN_DATE_NUM_FMT_IDS = frozenset(list(range(14, 23)) + list(range(27, 37)) + [45, 46, 47] + list(range(50, 59)))


def _strip_ns(tag: str) -> str:
    return tag.split("}", 1)[1] if "}" in tag else tag


def _col_ref_to_index(ref: str) -> int:
    m = CELL_REF_RE.match(ref)
    if not m:
        raise WorkerInputError("invalid_xlsx_cell", f"Invalid cell reference: {ref}")
    letters = m.group(1).upper()
    idx = 0
    for ch in letters:
        idx = idx * 26 + (ord(ch) - 64)
    return idx - 1


def _safe_parse_xml(raw: bytes, entry_name: str) -> ET.Element:
    if len(raw) > MAX_ENTRY_UNCOMPRESSED:
        raise WorkerInputError("zip_bomb_detected", f"XML entry too large: {entry_name}")
    if b"\x00" in raw:
        raise WorkerInputError("unsupported_xml_encoding", f"Null byte / UTF-16 rejected in {entry_name}")
    enc_m = XML_ENCODING_RE.search(raw[:200])
    if enc_m and enc_m.group(1).strip().lower() not in ALLOWED_ENCODINGS:
        raise WorkerInputError("unsupported_xml_encoding", f"Disallowed XML encoding in {entry_name}")
    lowered = raw.lower()
    if b"<!doctype" in lowered or b"<!entity" in lowered:
        raise WorkerInputError("xml_dtd_rejected", f"DTD or ENTITY declaration blocked in {entry_name}")
    try:
        return ET.fromstring(raw)
    except ET.ParseError as exc:
        raise WorkerInputError("invalid_xlsx_xml", f"Malformed XML in {entry_name}") from exc






def _validate_zip_members(zf: zipfile.ZipFile) -> dict[str, zipfile.ZipInfo]:
    infos = zf.infolist()
    if len(infos) > MAX_ZIP_ENTRIES:
        raise WorkerInputError("zip_bomb_detected", "XLSX exceeds entry count limit")
    total = 0
    mapping: dict[str, zipfile.ZipInfo] = {}
    for info in infos:
        name = info.filename
        if name.startswith("/") or name.startswith("\\") or "\\" in name:
            raise WorkerInputError("unsafe_zip_path", f"Disallowed zip entry path: {name}")
        norm = posixpath.normpath(name)
        if norm.startswith("..") or "/.." in norm:
            raise WorkerInputError("unsafe_zip_path", f"Traversal zip entry path: {name}")
        if info.file_size > MAX_ENTRY_UNCOMPRESSED:
            raise WorkerInputError("zip_bomb_detected", f"Entry uncompressed size exceeded: {name}")
        total += info.file_size
        if total > MAX_TOTAL_UNCOMPRESSED:
            raise WorkerInputError("zip_bomb_detected", "Total uncompressed size limit exceeded")
        if info.compress_size > 0 and info.file_size > info.compress_size * MAX_COMPRESSION_RATIO:
            raise WorkerInputError("zip_bomb_detected", f"Compression ratio exceeded: {name}")
        mapping[norm] = info
    return mapping


def _read_entry(zf: zipfile.ZipFile, info: zipfile.ZipInfo) -> bytes:
    with zf.open(info, "r") as handle:
        data = handle.read(MAX_ENTRY_UNCOMPRESSED + 1)
    if len(data) > MAX_ENTRY_UNCOMPRESSED:
        raise WorkerInputError("zip_bomb_detected", f"Stream exceeded limit: {info.filename}")
    return data


def _is_date_format_code(code: str) -> bool:
    cleaned = re.sub(r'"[^"]*"', "", code)
    cleaned = re.sub(r"\\.", "", cleaned)
    cleaned = re.sub(r"\[[^\]]*\]", "", cleaned)
    lowered = cleaned.lower()
    return ("y" in lowered) or ("d" in lowered) or ("m" in lowered and ("h" not in lowered or "s" not in lowered))


def _load_date_styles(zf: zipfile.ZipFile, members: dict[str, zipfile.ZipInfo]) -> set[int]:
    info = members.get("xl/styles.xml")
    if not info:
        return set()
    root = _safe_parse_xml(_read_entry(zf, info), "xl/styles.xml")
    custom_date_ids: set[int] = set()
    date_xf_indices: set[int] = set()

    for elem in root:
        tag = _strip_ns(elem.tag)
        if tag == "numFmts":
            for nf in elem:
                if _strip_ns(nf.tag) != "numFmt":
                    continue
                fmt_id_str = nf.attrib.get("numFmtId", "")
                fmt_code = nf.attrib.get("formatCode", "")
                if fmt_id_str.isdigit() and _is_date_format_code(fmt_code):
                    custom_date_ids.add(int(fmt_id_str))
        elif tag == "cellXfs":
            for idx, xf in enumerate(elem):
                if _strip_ns(xf.tag) != "xf":
                    continue
                nf_id_str = xf.attrib.get("numFmtId", "")
                if nf_id_str.isdigit():
                    nf_id = int(nf_id_str)
                    if nf_id in BUILTIN_DATE_NUM_FMT_IDS or nf_id in custom_date_ids:
                        date_xf_indices.add(idx)
    return date_xf_indices


def _load_shared_strings(zf: zipfile.ZipFile, members: dict[str, zipfile.ZipInfo]) -> list[str]:
    info = members.get("xl/sharedStrings.xml")
    if not info:
        return []
    root = _safe_parse_xml(_read_entry(zf, info), "xl/sharedStrings.xml")
    strings: list[str] = []
    for si in root:
        if _strip_ns(si.tag) != "si":
            continue
        parts: list[str] = []
        for child in si:
            ctag = _strip_ns(child.tag)
            if ctag == "t":
                parts.append(child.text or "")
            elif ctag == "r":
                for rchild in child:
                    if _strip_ns(rchild.tag) == "t":
                        parts.append(rchild.text or "")
        strings.append("".join(parts))
    return strings


def _resolve_first_sheet(zf: zipfile.ZipFile, members: dict[str, zipfile.ZipInfo]) -> tuple[str, bool]:
    wb_info = members.get("xl/workbook.xml")
    if not wb_info:
        raise WorkerInputError("invalid_xlsx", "Missing xl/workbook.xml")
    wb_root = _safe_parse_xml(_read_entry(zf, wb_info), "xl/workbook.xml")

    date1904 = False
    visible_sheet_rid: str | None = None
    for elem in wb_root.iter():
        tag = _strip_ns(elem.tag)
        if tag == "workbookPr":
            val = elem.attrib.get("date1904", "").strip().lower()
            date1904 = val in ("1", "true")
        elif tag == "sheet" and visible_sheet_rid is None:
            state = elem.attrib.get("state", "").strip().lower()
            if state in ("", "visible"):
                rid = elem.attrib.get("{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id")
                if not rid:
                    rid = elem.attrib.get("id")
                if rid:
                    visible_sheet_rid = rid

    if not visible_sheet_rid:
        raise WorkerInputError("invalid_xlsx", "No visible worksheet found in workbook")

    rels_info = members.get("xl/_rels/workbook.xml.rels")
    if not rels_info:
        raise WorkerInputError("invalid_xlsx", "Missing xl/_rels/workbook.xml.rels")

    rels_root = _safe_parse_xml(_read_entry(zf, rels_info), "xl/_rels/workbook.xml.rels")
    for rel in rels_root:
        if _strip_ns(rel.tag) != "Relationship":
            continue
        if rel.attrib.get("Id") == visible_sheet_rid:
            if rel.attrib.get("TargetMode", "").strip().lower() == "external":
                raise WorkerInputError("unsafe_zip_path", f"External sheet target blocked: {rel.attrib.get('Target')}")
            
            # Match strict OOXML relationship IDs
            r_id = rel.attrib.get("Id", "")

            target = rel.attrib.get("Target", "").strip().replace("\\", "/")
            if target.startswith("/"):
                sheet_path = posixpath.normpath(target.lstrip("/"))
            else:
                sheet_path = posixpath.normpath(posixpath.join("xl", target))
            if not sheet_path.startswith("xl/") or ".." in sheet_path:
                raise WorkerInputError("unsafe_zip_path", f"Disallowed sheet target: {target}")
            if sheet_path in members:
                return sheet_path, date1904
            else:
                raise WorkerInputError("invalid_xlsx", "Could not locate first visible worksheet")

    raise WorkerInputError("invalid_xlsx", "Could not locate first visible worksheet")



def _excel_serial_to_iso(raw_val: str, date1904: bool) -> str | None:
    try:
        dec = Decimal(raw_val.strip())
    except InvalidOperation:
        return None
    if not dec.is_finite():
        return None
    serial = int(dec.to_integral_value(rounding=ROUND_FLOOR))
    if date1904:
        if serial < 0 or serial > 2957003:
            return None
        return (datetime.date(1904, 1, 1) + datetime.timedelta(days=serial)).isoformat()
    if serial < 1 or serial > 2958465 or serial == 60:
        return None
    base = datetime.date(1899, 12, 31) if serial < 60 else datetime.date(1899, 12, 30)
    return (base + datetime.timedelta(days=serial)).isoformat()


def _validate_utr(val: str, row: int, col: int) -> str | None:
    # Detect scientific-notation or 15+-digit float-rounded UTRs without flagging normal currency (e.g. 100.00).
    s = val.strip()
    if not s:
        return None
    if 16 <= len(s) <= 22 and s.isascii() and s.isdigit():
        return None
    low = s.lower()
    if "e+" in low:
        parts = low.split("e+")
        if len(parts) == 2 and parts[1].isascii() and parts[1].isdigit() and int(parts[1]) >= 12:
            mantissa = parts[0].replace(".", "", 1)
            if mantissa and mantissa.isascii() and mantissa.isdigit():
                return "utr_precision_loss"
    if "." in s:
        left, right = s.split(".", 1)
        if len(left) >= 15 and left.isascii() and left.isdigit() and right and set(right) == {"0"}:
            return "utr_precision_loss"
    return None


def _is_ambiguous_date(val: str) -> bool:
    # DD/MM/YYYY vs MM/DD/YYYY (or DD-MM-YYYY) ambiguity: both <= 12 and distinct, 4-digit year last.
    s = val.strip()
    sep = '/' if '/' in s else ('-' if '-' in s else ('.' if '.' in s else ''))
    if not sep:
        return False
    parts = s.split(sep)
    if len(parts) == 3:
        d, m, y = parts[0], parts[1], parts[2]
        if d.isascii() and d.isdigit() and m.isascii() and m.isdigit() and y.isascii() and y.isdigit() and len(y) == 4:
            di, mi = int(d), int(m)
            if 1 <= di <= 12 and 1 <= mi <= 12 and di != mi:
                return True
    return False


def _parse_cell_ref(ref: str) -> tuple[int, int] | None:
    s = ref.strip().upper()
    i = 0
    while i < len(s) and "A" <= s[i] <= "Z":
        i += 1
    if i == 0 or i >= len(s):
        return None
    row_str = s[i:]
    if not (row_str.isascii() and row_str.isdigit()):
        return None
    col_idx = _col_ref_to_index(s[:i] + "1")
    row_num = int(row_str)
    if col_idx < 0 or row_num < 1:
        return None
    return row_num, col_idx


def _extract_merged_cells(sheet_root: ET.Element) -> list[tuple[int, int, int, int]]:
    merged: list[tuple[int, int, int, int]] = []
    for elem in sheet_root.iter():
        if _strip_ns(elem.tag) != "mergeCell":
            continue
        ref = elem.attrib.get("ref", "")
        if ":" not in ref:
            continue
        start_s, end_s = ref.split(":", 1)
        p1 = _parse_cell_ref(start_s)
        p2 = _parse_cell_ref(end_s)
        if p1 is None or p2 is None:
            continue
        r1, c1 = p1
        r2, c2 = p2
        merged.append((min(r1, r2), min(c1, c2), max(r1, r2), max(c1, c2)))
    return merged

def _extract_inline_str(cell: ET.Element) -> str:
    parts: list[str] = []
    for child in cell:
        if _strip_ns(child.tag) == "is":
            for node in child.iter():
                if _strip_ns(node.tag) == "t":
                    parts.append(node.text or "")
    return "".join(parts)



def read_xlsx_table(raw_bytes: bytes) -> tuple[list[str], list[tuple[int, list[str]]], list[dict[str, Any]]]:
    if len(raw_bytes) > MAX_XLSX_BYTES:
        raise WorkerInputError("file_too_large", "XLSX exceeds 1 MB limit")
    if len(raw_bytes) < 4 or raw_bytes[:2] != b"PK":
        raise WorkerInputError("invalid_xlsx", "File does not start with ZIP magic bytes")

    try:
        zf = zipfile.ZipFile(io.BytesIO(raw_bytes), "r")
    except zipfile.BadZipFile as exc:
        raise WorkerInputError("invalid_xlsx", "Corrupt XLSX zip archive") from exc

    with zf:
        members = _validate_zip_members(zf)
        shared_strings = _load_shared_strings(zf, members)
        date_styles = _load_date_styles(zf, members)
        sheet_path, date1904 = _resolve_first_sheet(zf, members)
        sheet_root = _safe_parse_xml(_read_entry(zf, members[sheet_path]), sheet_path)

    warnings: list[dict[str, Any]] = []
    merged_ranges = _extract_merged_cells(sheet_root)
    if merged_ranges:
        warnings.append({"code": "merged_cells_detected", "count": len(merged_ranges)})
    parsed_rows: list[tuple[int, dict[int, str]]] = []
    max_col = -1

    sheet_data: ET.Element | None = None
    for child in sheet_root:
        if _strip_ns(child.tag) == "sheetData":
            sheet_data = child
            break
    if sheet_data is None:
        raise WorkerInputError("empty_file", "Worksheet contains no sheetData")

    for row_elem in sheet_data:
        if _strip_ns(row_elem.tag) != "row":
            continue
        r_attr = row_elem.attrib.get("r", "")
        row_num = int(r_attr) if r_attr.isdigit() else (len(parsed_rows) + 1)
        if len(parsed_rows) > MAX_ROWS:
            raise WorkerInputError("too_many_rows", f"XLSX exceeds {MAX_ROWS} rows")

        row_map: dict[int, str] = {}
        next_col = 0
        for cell in row_elem:
            if _strip_ns(cell.tag) != "c":
                continue
            ref = cell.attrib.get("r", "")
            col_idx = _col_ref_to_index(ref) if ref else next_col
            if col_idx < 0 or col_idx >= MAX_COLS:
                raise WorkerInputError("too_many_columns", f"Cell column exceeds {MAX_COLS} limit: {ref}")
            next_col = col_idx + 1

            cell_type = cell.attrib.get("t", "n")
            style_attr = cell.attrib.get("s", "")
            style_idx = int(style_attr) if style_attr.isdigit() else -1

            has_formula = False
            v_text: str | None = None
            for sub in cell:
                stag = _strip_ns(sub.tag)
                if stag == "f":
                    has_formula = True
                elif stag == "v":
                    v_text = sub.text or ""

            val = ""
            if has_formula:
                warn: dict[str, Any] = {"code": "formula_cell_ignored", "row": row_num, "col": col_idx + 1}
                if v_text is not None and v_text.strip() != "":
                    warn["staleCacheIgnored"] = True
                warnings.append(warn)
                if cell_type == "e":
                    warnings.append({"code": "excel_error_cell", "row": row_num, "col": col_idx + 1})
                val = ""
            elif cell_type == "s":
                if v_text is not None and v_text.isdigit():
                    s_idx = int(v_text)
                    if 0 <= s_idx < len(shared_strings):
                        val = shared_strings[s_idx]
            elif cell_type == "inlineStr":
                val = _extract_inline_str(cell)
            elif cell_type == "b":
                val = "true" if v_text == "1" else "false"
            elif cell_type == "e":
                warnings.append({"code": "excel_error_cell", "row": row_num, "col": col_idx + 1})
                val = ""
            elif cell_type == "str":
                val = v_text or ""
            else:
                if v_text is not None:
                    if style_idx in date_styles:
                        iso = _excel_serial_to_iso(v_text, date1904)
                        if iso is not None:
                            val = iso
                        else:
                            warnings.append({"code": "invalid_excel_date", "row": row_num, "col": col_idx + 1})
                            val = v_text
                    else:
                        val = v_text

            clean_val = val.strip()
            if clean_val != "":
                if _is_ambiguous_date(clean_val):
                    warnings.append({"code": "ambiguous_date_quarantined", "row": row_num, "col": col_idx + 1})
                if _validate_utr(clean_val, row_num, col_idx + 1) == "utr_precision_loss":
                    warnings.append({"code": "utr_precision_loss", "row": row_num, "col": col_idx + 1})
                row_map[col_idx] = clean_val
                if col_idx > max_col:
                    max_col = col_idx

        if row_map:
            parsed_rows.append((row_num, row_map))

    if not parsed_rows or max_col < 0:
        raise WorkerInputError("empty_file", "Worksheet contains no populated rows")

    if merged_ranges:
        first_row_num = parsed_rows[0][0]
        rows_by_num = {rnum: rmap for rnum, rmap in parsed_rows}
        for r1, c1, r2, c2 in merged_ranges:
            if r1 <= first_row_num <= r2:
                warnings.append({"code": "merged_header_detected", "row": r1, "col": c1 + 1, "endRow": r2, "endCol": c2 + 1})
            anchor_val = rows_by_num.get(r1, {}).get(c1, "")
            if not anchor_val:
                continue
            for r in range(r1, r2 + 1):
                if r <= first_row_num or r not in rows_by_num:
                    continue
                for c in range(c1, min(c2 + 1, MAX_COLS)):
                    if c not in rows_by_num[r]:
                        rows_by_num[r][c] = anchor_val
                        if c > max_col:
                            max_col = c

    width = max_col + 1
    header_row_num, header_map = parsed_rows[0]
    _ = header_row_num
    headers = [header_map.get(c, "") for c in range(width)]
    if not any(headers):
        raise WorkerInputError("empty_file", "Worksheet header row is empty")

    rows: list[tuple[int, list[str]]] = []
    for rnum, rmap in parsed_rows[1:]:
        rows.append((rnum, [rmap.get(c, "") for c in range(width)]))
    return headers, rows, warnings