import ast, os, sys, argparse, re
from pathlib import Path

BANNED_MODULES = {"sqlalchemy", "django", "pandas", "openpyxl", "prisma", "sequelize", "typeorm", "drizzle-orm", "knex", "mongoose"}
BANNED_FUNCS = {"eval", "exec", "compile", "__import__", "float"}
BANNED_QUALIFIED = {"math.fsum", "builtins.eval", "builtins.exec", "builtins.compile", "builtins.__import__", "builtins.float", "pd.read_excel", "pandas.read_excel", "openpyxl.load_workbook"}
BANNED_KEYWORDS = {"verify": False, "shell": True}
BANNED_JS_ORMS = ["prisma", "sequelize", "typeorm", "drizzle-orm", "knex", "mongoose"]
BANNED_JS_PATTERNS = [r"dangerouslySetInnerHTML", r"(localStorage|sessionStorage)\.setItem\s*\(\s*[""](token|auth|access_token|accessToken|refresh_token|refreshToken|jwt|session)[""]", r"(?i)setItem\s*\(\s*[""].*(token|auth|access_token|accessToken|refresh_token|refreshToken|jwt|session)[""]"]

class GuardVisitor(ast.NodeVisitor):
    def __init__(self, filename, source):
        self.filename, self.source_lines, self.violations = filename, source.splitlines(), []
    def _is_allowed(self, lineno):
        return lineno-1 < len(self.source_lines) and "# ast-guard: allow-config" in self.source_lines[lineno-1]
    def visit_Import(self, n):
        for a in n.names:
            if a.name.split(".")[0] in BANNED_MODULES: self.violations.append(f"{self.filename}:{n.lineno}: Banned module: {a.name}")
        self.generic_visit(n)
    def visit_ImportFrom(self, n):
        if n.module:
            if n.module.split(".")[0] in BANNED_MODULES: self.violations.append(f"{self.filename}:{n.lineno}: Banned module: {n.module}")
            for a in n.names:
                full = f"{n.module}.{a.name}"
                if any(bm in full for bm in ["sqlalchemy.orm", "pandas.io", "math.fsum"]): self.violations.append(f"{self.filename}:{n.lineno}: Banned import: {full}")
        self.generic_visit(n)
    def visit_Call(self, n):
        if isinstance(n.func, ast.Name) and n.func.id in BANNED_FUNCS:
            if not (n.func.id == "float" and self._is_allowed(n.lineno)): self.violations.append(f"{self.filename}:{n.lineno}: Banned function: {n.func.id}")
        if isinstance(n.func, ast.Attribute):
            chain, c = [], n.func
            while isinstance(c, ast.Attribute): chain.insert(0, c.attr); c = c.value
            if isinstance(c, ast.Name): chain.insert(0, c.id)
            full = ".".join(chain)
            if full in BANNED_QUALIFIED:
                 if not (full == "builtins.float" and self._is_allowed(n.lineno)): self.violations.append(f"{self.filename}:{n.lineno}: Banned qualified call: {full}")
        for kw in n.keywords:
            if kw.arg in BANNED_KEYWORDS and isinstance(kw.value, ast.Constant) and kw.value.value == BANNED_KEYWORDS[kw.arg]:
                self.violations.append(f"{self.filename}:{n.lineno}: Banned kwarg: {kw.arg}={kw.value.value}")
        self.generic_visit(n)
    def visit_Constant(self, n):
        if isinstance(n.value, float) and "services/py-worker/ironledger_worker/" in self.filename and not self._is_allowed(n.lineno):
            self.violations.append(f"{self.filename}:{n.lineno}: Banned float literal in worker")
        self.generic_visit(n)

def check_python_file(path):
    with open(path, "r", encoding="utf-8") as f: source = f.read()
    v = GuardVisitor(path, source); v.visit(ast.parse(source)); return v.violations
def check_js_ts_file(path):
    v = []; 
    with open(path, "r", encoding="utf-8") as f: c = f.read()
    if path.endswith("package.json"):
        for o in BANNED_JS_ORMS:
            if f"{o}" in c: v.append(f"{path}: Banned ORM: {o}")
    else:
        for p in BANNED_JS_PATTERNS:
            if re.search(p, c): v.append(f"{path}: Banned security pattern: {p}")
    return v

def self_test():
    print("Running in-memory self-test...")
    test_cases = [("from math import fsum", 1), ("x = float(1.0)", 1), ("builtins.eval(""1"")", 1), ("import subprocess; subprocess.run(""c"", shell=True)", 1), ("requests.get(""u"", verify=False)", 1), ("float(1.0) # ast-guard: allow-config", 0), ("import sqlalchemy.orm", 1), ("import pandas.io", 1)]
    for code, expected_violations in test_cases:
        v = GuardVisitor("test.py", code); v.visit(ast.parse(code))
        if len(v.violations) != expected_violations: sys.exit(1)
    v = GuardVisitor("services/py-worker/ironledger_worker/test.py", "x = 1.0"); v.visit(ast.parse("x = 1.0"))
    if len(v.violations) != 1: sys.exit(1)
    print("Self-test passed.")

if __name__ == "__main__":
    p = argparse.ArgumentParser(); p.add_argument("--self-test", action="store_true"); args = p.parse_args()
    if args.self_test: self_test(); sys.exit(0)
    all_v, py_scanned, js_scanned = [], 0, 0
    for root, _, files in os.walk("."):
        for file in files:
            full = Path(os.path.join(root, file)).as_posix()
            if any(x in full for x in ["node_modules", ".venv", "dist", ".git", "__pycache__"]): continue
            if file.endswith(".py") and any(x in full for x in ["services/py-worker/ironledger_worker/", "apps/api/", "apps/web/"]):
                py_scanned += 1
                try: all_v.extend(check_python_file(full))
                except Exception as e: all_v.append(f"{full}: SyntaxError or read error: {e}")
            elif file.endswith((".ts", ".tsx", ".js", ".mjs", "package.json")) and ("apps/api" in full or "apps/web" in full or "db/postgres" in full or "db/mongo" in full):
                js_scanned += 1
                try: all_v.extend(check_js_ts_file(full))
                except Exception as e: all_v.append(f"{full}: Read error: {e}")
    print(f"Scanned {py_scanned} Python file(s) and {js_scanned} JS/TS/package.json file(s).")
    if py_scanned == 0 or js_scanned == 0: sys.exit(1)
    if all_v:
        for v in all_v: print(v); sys.exit(1)
    print("0 violations found.")
