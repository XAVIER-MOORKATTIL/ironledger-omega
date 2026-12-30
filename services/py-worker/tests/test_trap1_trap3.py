import unittest
import json
import base64
import io
import os
import shutil
import zipfile
import sys
import subprocess
from decimal import Decimal
from ironledger_worker.pdf_report import generate_pdf
from ironledger_worker.xlsx_writer import write_xlsx
from ironledger_worker.rule_dsl import evaluate_rule

class TestTrap1Trap3(unittest.TestCase):
    def test_xlsx_writer_basics(self):
        # Test column indexing
        sheets = {"Sheet1": [["A", "AA"], ["1", "2"]]}
        out = io.BytesIO()
        write_xlsx(sheets, out)
        self.assertGreater(len(out.getvalue()), 0)

    def test_xlsx_formula_injection(self):
        # Test neutralizing formula injection
        sheets = {"Sheet1": [["Val"], ["=SUM(1,1)"]]}
        out = io.BytesIO()
        write_xlsx(sheets, out)
        # Check inside the zip
        with zipfile.ZipFile(out, 'r') as zf:
            content = zf.read('xl/worksheets/sheet1.xml')
            self.assertIn(b"'=SUM(1,1)", content)
            self.assertNotIn(b"<f>", content)

    def test_xlsx_utr_preservation(self):
        # 19 digit UTR preserved
        utr = "1234567890123456789"
        sheets = {"Sheet1": [["UTR"], [utr]]}
        out = io.BytesIO()
        write_xlsx(sheets, out)
        with zipfile.ZipFile(out, 'r') as zf:
            content = zf.read('xl/worksheets/sheet1.xml')
            self.assertIn(utr.encode(), content)

    def test_xlsx_formula_valid(self):
        # Test structured formula valid
        sheets = {"Sheet1": [[{"formula": "SUM(1,1)", "cached": "2"}]]}
        out = io.BytesIO()
        write_xlsx(sheets, out)
        with zipfile.ZipFile(out, 'r') as zf:
            content = zf.read('xl/worksheets/sheet1.xml')
            self.assertIn(b"<f>SUM(1,1)</f>", content)
            self.assertIn(b"<v>2</v>", content)

    def test_xlsx_formula_invalid(self):
        # Test blocked formula
        sheets = {"Sheet1": [[{"formula": "HYPERLINK('http://evil','x')", "cached": "x"}]]}
        out = io.BytesIO()
        write_xlsx(sheets, out)
        with zipfile.ZipFile(out, 'r') as zf:
            content = zf.read('xl/worksheets/sheet1.xml')
            self.assertNotIn(b"<f>HYPERLINK", content)

    def test_pdf_unicode(self):
        # Test PDF unicode rendering
        pdf_bytes = generate_pdf("hash", Decimal("100"), "2024-01-01", unicode_note="₹ CJK 🚀")
        self.assertTrue(pdf_bytes.startswith(b"%PDF-"))
        self.assertIn(b"Forensic Certificate", pdf_bytes)

    def test_pdf_sha256(self):
        # Deterministic SHA check
        sha = "d7a8f1"
        pdf_bytes = generate_pdf(sha, Decimal("100"), "2024-01-01")
        self.assertIn(sha.encode(), pdf_bytes)

    def test_xlsx_reader_rejected(self):
        from ironledger_worker.xlsx_reader import read_xlsx_table
        from ironledger_worker.money import WorkerInputError
        # Test 40 KB zip bomb
        bomb = b"PK" + b"\x00" * 40000
        with self.assertRaises(WorkerInputError):
            read_xlsx_table(bomb)
        
        # Test XXE/DTD (partial check)
        dtd = b'<!DOCTYPE root [ <!ENTITY xxe "evil"> ]>'
        with self.assertRaises(WorkerInputError):
            read_xlsx_table(dtd)

    def test_rule_dsl_payloads(self):
        # Blocked payloads
        blocked = {
            "__class__": ValueError,
            "__import__('os')": ValueError,
            "9**9**9": ValueError,
            "lambda x: x": ValueError,
            "[x for x in range(10)]": ValueError,
            "unknown_field": ValueError
        }
        for p, exc in blocked.items():
            with self.subTest(payload=p):
                with self.assertRaises(exc):
                    evaluate_rule(p, {})

    def test_worker_ping(self):
        import subprocess
        import sys
        
        for _ in range(5):
            res = subprocess.run(
                [sys.executable, "-m", "ironledger_worker", "--mode", "ping"],
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=20
            )
            self.assertEqual(res.returncode, 0)
            data = json.loads(res.stdout)
            self.assertTrue(data["ok"])
            if data.get("vm_rss_kb"):
                self.assertLess(int(data["vm_rss_kb"]), 100000)

if __name__ == "__main__":
    unittest.main()

