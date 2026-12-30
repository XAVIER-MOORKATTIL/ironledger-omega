from __future__ import annotations
import os
from fpdf import FPDF
from fpdf.enums import XPos, YPos
import datetime
from decimal import Decimal
import hashlib
import os
import sys

class ForensicCertificate(FPDF):
    def __init__(self, sha256: str, total: Decimal, timestamp: str, unicode_note: str = ""):
        super().__init__()
        self.sha256 = sha256
        self.total = total
        self.timestamp = timestamp
        self.unicode_note = unicode_note
        self.set_title(f"Forensic Certificate: {sha256[:8]}")
        self.set_subject(f"sha256:{sha256}")
        self.set_keywords(sha256)
        
        # Fallback fonts
        fonts = []
        if sys.platform == "win32":
            fonts = [r"C:\Windows\Fonts\seguiemj.ttf", r"C:\Windows\Fonts\msyh.ttc", r"C:\Windows\Fonts\msgothic.ttc"]
        else:
            # Simple glob for Linux CJK
            import glob
            fonts = glob.glob("/usr/share/fonts/opentype/noto/NotoSansCJK-*.ttc")
            
        available_fonts = [f for f in fonts if os.path.exists(f)]
        for i, f in enumerate(available_fonts):
            self.add_font(f"fallback_{i}", "", f)
        
        self.set_fallback_fonts([f"fallback_{i}" for i in range(len(available_fonts))])
            
        font_paths = [
            "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
            "C:\\Windows\\Fonts\\Nirmala.ttf",
            "C:\\Windows\\Fonts\\segoeui.ttf",
            "C:\\Windows\\Fonts\\arial.ttf"
        ]
        font_path = next((p for p in font_paths if os.path.exists(p)), None)
        if not font_path:
            raise RuntimeError("No suitable font file found")
            
        self.add_font("DejaVu", "", font_path)
        self.set_font("DejaVu", size=12)

    def header(self):
        self.set_font("DejaVu", "", 12)
        self.cell(0, 10, f"Forensic Certificate {self.unicode_note}", new_x=XPos.LMARGIN, new_y=YPos.NEXT, align="C")

    def footer(self):
        self.set_y(-15)
        self.set_font("DejaVu", "", 8)
        self.cell(0, 10, f"Generated: {self.timestamp} | SHA-256: {self.sha256[:16]}", new_x=XPos.RIGHT, new_y=YPos.TOP, align="C")

def generate_pdf(sha256: str, total: Decimal, timestamp: str, unicode_note: str = "") -> bytes:
    pdf = ForensicCertificate(sha256, total, timestamp, unicode_note)
    pdf.add_page()
    pdf.cell(0, 10, f"SHA-256: {sha256}", new_x=XPos.LMARGIN, new_y=YPos.NEXT)
    pdf.cell(0, 10, f"Total: {total}", new_x=XPos.LMARGIN, new_y=YPos.NEXT)
    pdf.cell(0, 10, f"Timestamp: {timestamp}", new_x=XPos.LMARGIN, new_y=YPos.NEXT)
    return bytes(pdf.output())

