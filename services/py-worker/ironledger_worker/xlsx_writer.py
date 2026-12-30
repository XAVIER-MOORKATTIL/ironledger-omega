from __future__ import annotations

import io
import zipfile
import xml.sax.saxutils
from decimal import Decimal
from typing import Any, Union

def _col_index_to_letters(idx: int) -> str:
    res = ""
    while idx >= 0:
        res = chr(65 + (idx % 26)) + res
        idx = (idx // 26) - 1
    return res

def write_xlsx(
    sheets: dict[str, list[list[Union[str, dict[str, str]]]]],
    output_stream: io.BytesIO
) -> None:
    # Minimalistic OOXML writer
    with zipfile.ZipFile(output_stream, "w", zipfile.ZIP_DEFLATED) as zf:
        # [Content_Types].xml
        zf.writestr("[Content_Types].xml", (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
            '<Default Extension="xml" ContentType="application/xml"/>'
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
            '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
            + "".join(f'<Override PartName="/xl/worksheets/sheet{i+1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' for i in range(len(sheets))) +
            '</Types>'
        ))

        # _rels/.rels
        zf.writestr("_rels/.rels", (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
            '</Relationships>'
        ))

        # xl/workbook.xml
        sheet_xmls = []
        for i, name in enumerate(sheets.keys()):
            safe_name = name[:31].translate(str.maketrans(': \\ / ? * [ ]', '             '))
            sheet_xmls.append(f'<sheet name={xml.sax.saxutils.quoteattr(safe_name)} sheetId="{i+1}" r:id="rId{i+2}"/>')
        
        zf.writestr("xl/workbook.xml", (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
            '<sheets>' + "".join(sheet_xmls) + '</sheets>'
            '</workbook>'
        ))

        # xl/_rels/workbook.xml.rels
        rels = []
        for i in range(len(sheets)):
            rels.append(f'<Relationship Id="rId{i+2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet{i+1}.xml"/>')
        
        zf.writestr("xl/_rels/workbook.xml.rels", (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + "".join(rels) + '</Relationships>'
        ))

        # xl/styles.xml
        zf.writestr("xl/styles.xml", (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
            '<numFmts count="0"/>'
            '<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>'
            '<fills count="1"><fill><patternFill patternType="none"/></fill></fills>'
            '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
            '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
            '<cellXfs count="2">'
            '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
            '<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>'
            '</cellXfs>'
            '</styleSheet>'
        ))

        # Worksheets
        allowed_formulas = {"SUMIFS", "SUM", "INDEX", "MATCH"}
        for i, (name, rows) in enumerate(sheets.items()):
            xml_rows = []
            for r_idx, row in enumerate(rows):
                xml_cells = []
                for c_idx, val in enumerate(row):
                    col_ref = _col_index_to_letters(c_idx) + str(r_idx + 1)
                    if isinstance(val, dict):
                        f = val.get("formula", "")
                        c = val.get("cached", "")
                        # Strict validation
                        if not any(f.startswith(func + "(") for func in allowed_formulas):
                             safe_val = "'" + xml.sax.saxutils.escape(str(val))
                             xml_cells.append(f'<c r="{col_ref}" t="inlineStr"><is><t>{safe_val}</t></is></c>')
                        else:
                             xml_cells.append(f'<c r="{col_ref}"><f>{xml.sax.saxutils.escape(f)}</f><v>{xml.sax.saxutils.escape(c)}</v></c>')
                    else:
                        if isinstance(val, (int, Decimal)):
                            xml_cells.append(f'<c r="{col_ref}"><v>{str(val)}</v></c>')
                        else:
                            val_str = str(val)
                            if len(val_str) >= 16 and len(val_str) <= 22 and val_str.isdigit():
                                xml_cells.append(f'<c r="{col_ref}" s="1" t="inlineStr"><is><t>{xml.sax.saxutils.escape(val_str)}</t></is></c>')
                            elif any(val_str.startswith(p) for p in ("=", "+", "-", "@", " ", "\t", "\r")):
                                xml_cells.append(f'<c r="{col_ref}" t="inlineStr"><is><t>\'{xml.sax.saxutils.escape(val_str)}</t></is></c>')
                            else:
                                xml_cells.append(f'<c r="{col_ref}" t="inlineStr"><is><t>{xml.sax.saxutils.escape(val_str)}</t></is></c>')
                xml_rows.append(f'<row r="{r_idx+1}">' + "".join(xml_cells) + '</row>')
            
            zf.writestr(f"xl/worksheets/sheet{i+1}.xml", (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
                '<sheetData>' + "".join(xml_rows) + '</sheetData>'
                '</worksheet>'
            ))
