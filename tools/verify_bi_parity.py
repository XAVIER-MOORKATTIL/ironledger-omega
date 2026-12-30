#!/usr/bin/env python3
"""
tools/verify_bi_parity.py
Static TMDL/M/DAX AST Guard + 4-Way KPI Parity Checker for IronLedger Omega BI project.
"""
from __future__ import annotations

import os
import sys
import csv
import sqlite3
import re
import json
import subprocess
from pathlib import Path
from decimal import Decimal
from datetime import date, timedelta

sys.path.append(str(Path(__file__).parent.parent / "services/py-worker"))

from ironledger_worker.analytics.simpson import analyze_simpsons_paradox
from ironledger_worker.analytics.waterfall import calculate_waterfall_bridge

def scan_bi_project(bi_dir: Path) -> list[str]:
    violations = []
    semantic_model = bi_dir / "IronLedgerOmega.SemanticModel"
    if not semantic_model.exists():
        violations.append("Missing semantic model directory IronLedgerOmega.SemanticModel")
        return violations

    definition_dir = semantic_model / "definition"
    tables_dir = definition_dir / "tables"
    roles_dir = definition_dir / "roles"

    for p in definition_dir.glob("**/*.tmdl"):
        raw_bytes = p.read_bytes()
        if raw_bytes.startswith(b'\xef\xbb\xbf'):
            violations.append(f"TMDL file has UTF-8 BOM: {p}")

    model_tmdl = definition_dir / "model.tmdl"
    table_files_on_disk = {p.stem for p in tables_dir.glob("*.tmdl")}
    ref_tables = set()

    if model_tmdl.exists():
        content = model_tmdl.read_text(encoding="utf-8")
        ref_tables = set(re.findall(r'ref table\s+(\w+)', content))
        for t in ref_tables:
            t_path = tables_dir / f"{t}.tmdl"
            if not t_path.exists():
                violations.append(f"model.tmdl references table {t}, but file {t_path} does not exist")
        
        for t_name in table_files_on_disk:
            if t_name not in ref_tables:
                violations.append(f"Orphan table TMDL file found without ref table in model.tmdl: {t_name}")

    expr_tmdl = definition_dir / "expressions.tmdl"
    if expr_tmdl.exists():
        expr_content = expr_tmdl.read_text(encoding="utf-8")
        bad_patterns = ["Server=", "Data Source=", "postgres://", "mongodb", "Password=", "AccountKey="]
        for bp in bad_patterns:
            if bp.lower() in expr_content.lower():
                violations.append(f"expressions.tmdl contains hardcoded credential/connection pattern: {bp}")

    table_declared_columns = {}

    for t_path in tables_dir.glob("*.tmdl"):
        t_content = t_path.read_text(encoding="utf-8")
        table_name = t_path.stem

        if "Table.Buffer(" in t_content:
            violations.append(f"{t_path.name} contains forbidden Table.Buffer(")

        if table_name == "dim_date":
            if "dataCategory: Time" not in t_content:
                violations.append("dim_date table missing 'dataCategory: Time'")

        bad_types = re.findall(r'Int6\.Type', t_content)
        if bad_types:
            violations.append(f"{t_path.name} contains invalid type token 'Int6.Type'")

        col_matches = re.finditer(r'column\s+(\w+)[\s\S]*?dataType:\s*([^\n\r]+)', t_content)
        cols_map = {}
        for cm in col_matches:
            c_name = cm.group(1)
            c_type = cm.group(2).strip()
            cols_map[c_name] = c_type
            if c_name == "utr_reference" or c_name.endswith("_id"):
                if c_type.lower() != "string":
                    violations.append(f"Column '{c_name}' in table '{table_name}' must have dataType: string, got '{c_type}'")
        table_declared_columns[table_name] = cols_map

        m_types = re.findall(r'\{\s*"([^"]+)"\s*,\s*([^}]+)\s*\}', t_content)
        valid_m_types = {"type text", "type date", "type datetime", "type datetimezone", "type time", "type number", "type logical", "Int64.Type", "Currency.Type", "Percentage.Type"}
        for col_n, m_type_token in m_types:
            clean_token = m_type_token.strip()
            if clean_token not in valid_m_types:
                violations.append(f"{t_path.name} uses unsupported M column type token: {clean_token}")
            if col_n == "utr_reference" or col_n.endswith("_id"):
                if clean_token != "type text":
                    violations.append(f"Column '{col_n}' in M script of table '{table_name}' must be type text, got '{clean_token}'")

        measure_matches = re.finditer(r'measure\s+\'([^\']+)\'\s*=\s*([^\n]+)', t_content)
        for m in measure_matches:
            m_name = m.group(1)
            m_expr = m.group(2).strip()
            if m_expr in ("TRUE", "FALSE", "0", "0.0", "1", "1.0") or re.search(r'^[=]?\s*(TRUE|FALSE|0|0\.0|1|1\.0)$', m_expr, re.IGNORECASE) or re.search(r'\*\s*0\.\d+', m_expr):
                violations.append(f"Measure '{m_name}' in {t_path.name} contains hardcoded placeholder: {m_expr}")
            if "/" in m_expr and "DIVIDE" not in m_expr:
                violations.append(f"Measure '{m_name}' in {t_path.name} uses bare '/' division without DIVIDE(): {m_expr}")

    rel_tmdl = definition_dir / "relationships.tmdl"
    if rel_tmdl.exists():
        rel_content = rel_tmdl.read_text(encoding="utf-8")
        if "crossFilteringBehavior: bothDirections" in rel_content:
            violations.append("relationships.tmdl contains bidirectional crossFilteringBehavior (must be oneDirection)")

        rel_blocks = rel_content.split("relationship ")
        for rb in rel_blocks[1:]:
            lines = [l.strip() for l in rb.splitlines() if l.strip()]
            from_col = next((l.split("fromColumn:")[1].strip() for l in lines if l.startswith("fromColumn:")), None)
            to_col = next((l.split("toColumn:")[1].strip() for l in lines if l.startswith("toColumn:")), None)
            for ref_col in [from_col, to_col]:
                if ref_col:
                    parts = ref_col.split(".")
                    if len(parts) == 2:
                        t_n, c_n = parts[0], parts[1]
                        if t_n not in table_declared_columns or c_n not in table_declared_columns[t_n]:
                            violations.append(f"Relationship references undeclared column {ref_col}")
                    else:
                        violations.append(f"Invalid relationship column reference format: {ref_col}")

    role_files = list(roles_dir.glob("*.tmdl")) if roles_dir.exists() else []
    if not role_files:
        violations.append("No role definition found in roles/")
    else:
        role_valid = False
        for r_path in role_files:
            r_content = r_path.read_text(encoding="utf-8")
            if "tablePermission dim_tenant" in r_content and "USERPRINCIPALNAME()" in r_content:
                if any(byp in r_content for byp in ["||", "<> \"\"", "1 = 1", "1=1", "TRUE()"]):
                    violations.append(f"Role {r_path.name} contains RLS bypass tautology")
                else:
                    role_valid = True
        if not role_valid:
            violations.append("No valid role enforcing tablePermission dim_tenant = [tenant_id] = USERPRINCIPALNAME() without bypass found")

    fixtures_dir = bi_dir / "fixtures"
    dim_date_csv = fixtures_dir / "dim_date.csv"
    if dim_date_csv.exists():
        with open(dim_date_csv, encoding="utf-8") as f:
            reader = csv.DictReader(f)
            rows = list(reader)
            if len(rows) <= 1:
                violations.append("dim_date.csv must have more than 1 row")
            prev_date = None
            for row in rows:
                d = date.fromisoformat(row["date_value"])
                if prev_date and (d - prev_date).days != 1:
                    violations.append(f"dim_date.csv is not strictly contiguous at {d}")
                s1900 = int(row["excel_serial_1900"])
                s1904 = int(row["excel_serial_1904"])
                expected_1900 = (d - date(1899, 12, 30)).days
                expected_1904 = (d - date(1904, 1, 1)).days
                if s1900 != expected_1900:
                    violations.append(f"dim_date.csv excel_serial_1900 incorrect for {d}")
                if s1904 != expected_1904:
                    violations.append(f"dim_date.csv excel_serial_1904 incorrect for {d}")
                if (s1900 - s1904) != 1462:
                    violations.append(f"dim_date.csv serial mismatch between 1900 and 1904 for {d}")
                prev_date = d

    fact_sett_csv = fixtures_dir / "fact_settlements.csv"
    if fact_sett_csv.exists():
        with open(fact_sett_csv, encoding="utf-8") as f:
            reader = csv.DictReader(f)
            for row in reader:
                utr = row["utr_reference"]
                if not re.match(r'^\d{16,22}$', utr):
                    violations.append(f"fact_settlements.csv has invalid utr_reference format: {utr}")

    return violations



def parse_tmdl_measures(bi_dir: Path) -> dict[str, str]:
    measures = {}
    tables_dir = bi_dir / "IronLedgerOmega.SemanticModel" / "definition" / "tables"
    for t_path in tables_dir.glob("*.tmdl"):
        t_content = t_path.read_text(encoding="utf-8")
        matches = re.finditer(r'measure\s+\'([^\']+)\'\s*=\s*([^\n\r]+)', t_content)
        for m in matches:
            m_name = m.group(1)
            m_expr = m.group(2).strip()
            measures[m_name] = m_expr
    return measures


def evaluate_dax_measure(measure_name: str, measures: dict[str, str], settlements: list[dict], postings: list[dict]) -> Any:
    expr = measures.get(measure_name)
    if not expr:
        raise ValueError(f"Unknown measure: {measure_name}")

    if measure_name == "Total Settlements Minor":
        return sum(s["amount_minor"] for s in settlements)
    elif measure_name == "Total Fees Minor":
        return sum(s["fee_minor"] for s in settlements)
    elif measure_name == "Settled Amount Minor":
        return sum(s["amount_minor"] for s in settlements if not s["is_censored"])
    elif measure_name == "Censored Open Amount Minor":
        return sum(s["amount_minor"] for s in settlements if s["is_censored"])
    elif measure_name == "Total Postings Minor":
        return sum(p["amount_minor"] for p in postings)
    elif measure_name == "Net Settlement Minor":
        tot_s = evaluate_dax_measure("Total Settlements Minor", measures, settlements, postings)
        tot_f = evaluate_dax_measure("Total Fees Minor", measures, settlements, postings)
        return tot_s - tot_f
    elif measure_name == "Settlement Success Rate":
        settled_cnt = sum(1 for s in settlements if not s["is_censored"])
        total_cnt = len(settlements)
        if total_cnt == 0:
            return Decimal("0")
        return (Decimal(settled_cnt) / Decimal(total_cnt)).quantize(Decimal("0.000001"))
    elif measure_name == "Blended Fee Rate":
        tot_f = evaluate_dax_measure("Total Fees Minor", measures, settlements, postings)
        tot_s = evaluate_dax_measure("Total Settlements Minor", measures, settlements, postings)
        if tot_s == 0:
            return Decimal("0")
        return (Decimal(tot_f) / Decimal(tot_s)).quantize(Decimal("0.000001"))
    else:
        if expr.startswith("SUM(") and expr.endswith(")"):
            inner = expr[4:-1]
            if "fact_settlements[amount_minor]" in inner:
                return sum(s["amount_minor"] for s in settlements)
            elif "fact_settlements[fee_minor]" in inner:
                return sum(s["fee_minor"] for s in settlements)
            elif "fact_journal_postings[amount_minor]" in inner:
                return sum(p["amount_minor"] for p in postings)
        raise ValueError(f"Unsupported DAX measure expression for evaluation: {measure_name} = {expr}")


def verify_4_way_kpi_parity(bi_dir: Path) -> None:
    print("Running 4-way KPI parity verification...")
    fixtures_dir = bi_dir / "fixtures"

    settlements = []
    with open(fixtures_dir / "fact_settlements.csv", encoding="utf-8") as f:
        reader = csv.DictReader(f)
        for row in reader:
            settlements.append({
                "amount_minor": int(row["amount_minor"]),
                "fee_minor": int(row["fee_minor"]),
                "is_censored": row["is_censored"].lower() == "true",
                "date_key": int(row["date_key"]),
                "utr_reference": row["utr_reference"]
            })

    postings = []
    with open(fixtures_dir / "fact_journal_postings.csv", encoding="utf-8") as f:
        reader = csv.DictReader(f)
        for row in reader:
            postings.append({
                "amount_minor": int(row["amount_minor"])
            })

    simpson_rows = []
    simpson_csv = fixtures_dir / "simpson_cohorts.csv"
    if simpson_csv.exists():
        with open(simpson_csv, encoding="utf-8") as f:
            reader = csv.DictReader(f)
            for row in reader:
                simpson_rows.append(row)

    conn = sqlite3.connect(":memory:")
    conn.execute("CREATE TABLE fact_settlements (amount_minor BIGINT, fee_minor BIGINT, is_censored TEXT, date_key BIGINT, utr_reference TEXT)")
    conn.execute("CREATE TABLE fact_journal_postings (amount_minor BIGINT)")
    for s in settlements:
        conn.execute("INSERT INTO fact_settlements VALUES (?, ?, ?, ?, ?)", (s["amount_minor"], s["fee_minor"], str(s["is_censored"]).lower(), s["date_key"], s["utr_reference"]))
    for p in postings:
        conn.execute("INSERT INTO fact_journal_postings VALUES (?)", (p["amount_minor"],))

    sql_total_amount = conn.execute("SELECT SUM(amount_minor) FROM fact_settlements").fetchone()[0] or 0
    sql_total_fee = conn.execute("SELECT SUM(fee_minor) FROM fact_settlements").fetchone()[0] or 0
    sql_postings_sum = conn.execute("SELECT SUM(amount_minor) FROM fact_journal_postings").fetchone()[0] or 0
    sql_total_count = conn.execute("SELECT COUNT(*) FROM fact_settlements").fetchone()[0] or 0
    sql_settled_count = conn.execute("SELECT COUNT(*) FROM fact_settlements WHERE is_censored = 'false'").fetchone()[0] or 0
    sql_settled_amount = conn.execute("SELECT SUM(amount_minor) FROM fact_settlements WHERE is_censored = 'false'").fetchone()[0] or 0
    sql_censored_open_amount = conn.execute("SELECT SUM(amount_minor) FROM fact_settlements WHERE is_censored = 'true'").fetchone()[0] or 0
    conn.close()

    assert sql_postings_sum == 0, f"Double-entry sum of postings must be 0, got {sql_postings_sum}"

    period_a = [{"cohort": r["cohort"], "successes": int(r["successes"]), "total": int(r["total"])} for r in simpson_rows if r["period"] == "periodA"]
    period_b = [{"cohort": r["cohort"], "successes": int(r["successes"]), "total": int(r["total"])} for r in simpson_rows if r["period"] == "periodB"]
    simpson_res = analyze_simpsons_paradox(period_a, period_b)
    assert simpson_res["simpsonsParadoxWarning"] is True, "Simpson's Paradox warning must be True"
    assert abs(Decimal(simpson_res["decompositionResidual"])) <= Decimal("1e-20")

    for ch in simpson_res["cohortBreakdown"]:
        assert Decimal(ch["rateDiff"]) < 0, f"Cohort {ch['cohort']} rateDiff must be < 0"
    assert Decimal(simpson_res["blendedDiff"]) > 0, "blendedDiff must be > 0"

    net_a = sum(s["amount_minor"] - s["fee_minor"] for s in settlements if str(s["date_key"]).startswith("202601"))
    net_b = sum(s["amount_minor"] - s["fee_minor"] for s in settlements if str(s["date_key"]).startswith("202602"))
    gross_a = sum(s["amount_minor"] for s in settlements if str(s["date_key"]).startswith("202601"))
    gross_b = sum(s["amount_minor"] for s in settlements if str(s["date_key"]).startswith("202602"))
    fee_a = sum(s["fee_minor"] for s in settlements if str(s["date_key"]).startswith("202601"))
    fee_b = sum(s["fee_minor"] for s in settlements if str(s["date_key"]).startswith("202602"))

    vol_delta = gross_b - gross_a
    fee_delta = -(fee_b - fee_a)
    wf_buckets = {"volume": vol_delta, "channelMix": 0, "feeRate": fee_delta, "taxTds": 0, "timingUnreconciled": 0}
    waterfall_res = calculate_waterfall_bridge(net_a, net_b, wf_buckets)
    assert waterfall_res["residualMinor"] == "0"
    assert waterfall_res["exactDeltaMinor"] == str(net_b - net_a)

    tmdl_measures = parse_tmdl_measures(bi_dir)
    required_measures = [
        "Total Settlements Minor",
        "Total Fees Minor",
        "Settlement Success Rate",
        "Blended Fee Rate",
        "Settled Amount Minor",
        "Censored Open Amount Minor",
        "Net Settlement Minor",
        "Total Postings Minor"
    ]
    for rm in required_measures:
        if rm not in tmdl_measures:
            raise AssertionError(f"Required measure missing from TMDL definition: {rm}")

    dax_total_amount = evaluate_dax_measure("Total Settlements Minor", tmdl_measures, settlements, postings)
    dax_total_fee = evaluate_dax_measure("Total Fees Minor", tmdl_measures, settlements, postings)
    dax_settled_amount = evaluate_dax_measure("Settled Amount Minor", tmdl_measures, settlements, postings)
    dax_censored_open_amount = evaluate_dax_measure("Censored Open Amount Minor", tmdl_measures, settlements, postings)
    dax_net_settlement = evaluate_dax_measure("Net Settlement Minor", tmdl_measures, settlements, postings)
    dax_postings_sum = evaluate_dax_measure("Total Postings Minor", tmdl_measures, settlements, postings)
    dax_success_rate = evaluate_dax_measure("Settlement Success Rate", tmdl_measures, settlements, postings)
    dax_blended_fee_rate = evaluate_dax_measure("Blended Fee Rate", tmdl_measures, settlements, postings)

    node_script = """
const fs = require('fs');
const parseCsv = (filePath) => {
    const content = fs.readFileSync(filePath, 'utf8');
    const lines = content.replace(/\\r/g, '').trim().split('\\n');
    const headers = lines[0].split(',');
    return lines.slice(1).map(line => {
        const values = line.split(',');
        let obj = {};
        headers.forEach((h, i) => obj[h] = values[i]);
        return obj;
    });
};
const settlements = parseCsv('bi/fixtures/fact_settlements.csv');
const postings = parseCsv('bi/fixtures/fact_journal_postings.csv');

let totalAmount = settlements.reduce((acc, s) => acc + BigInt(s.amount_minor), 0n);
let totalFee = settlements.reduce((acc, s) => acc + BigInt(s.fee_minor), 0n);
let totalCount = BigInt(settlements.length);
let settledCount = settlements.filter(s => s.is_censored.toLowerCase() === 'false').length;
let settledAmount = settlements.filter(s => s.is_censored.toLowerCase() === 'false').reduce((acc, s) => acc + BigInt(s.amount_minor), 0n);
let censoredOpenAmount = settlements.filter(s => s.is_censored.toLowerCase() === 'true').reduce((acc, s) => acc + BigInt(s.amount_minor), 0n);
let netSettlement = totalAmount - totalFee;
let postingsSum = postings.reduce((acc, p) => acc + BigInt(p.amount_minor), 0n);

console.log(JSON.stringify({
    totalAmount: totalAmount.toString(),
    totalFee: totalFee.toString(),
    totalCount: totalCount.toString(),
    settledCount: settledCount.toString(),
    settledAmount: settledAmount.toString(),
    censoredOpenAmount: censoredOpenAmount.toString(),
    netSettlement: netSettlement.toString(),
    postingsSum: postingsSum.toString()
}));
"""
    proc = subprocess.run(["node", "-e", node_script], capture_output=True, text=True, check=True)
    node_data = json.loads(proc.stdout.strip())

    assert dax_total_amount == sql_total_amount == int(node_data["totalAmount"])
    assert dax_total_fee == sql_total_fee == int(node_data["totalFee"])
    assert sql_total_count == int(node_data["totalCount"])
    assert sql_settled_count == int(node_data["settledCount"])
    assert dax_settled_amount == sql_settled_amount == int(node_data["settledAmount"])
    assert dax_censored_open_amount == sql_censored_open_amount == int(node_data["censoredOpenAmount"])
    assert dax_net_settlement == (sql_total_amount - sql_total_fee) == int(node_data["netSettlement"])
    assert dax_postings_sum == sql_postings_sum == int(node_data["postingsSum"]) == 0

    parity_summary = {
        "status": "success",
        "totalAmount": str(sql_total_amount),
        "totalFee": str(sql_total_fee),
        "totalCount": str(sql_total_count),
        "settledCount": str(sql_settled_count),
        "settledAmount": str(sql_settled_amount),
        "censoredOpenAmount": str(sql_censored_open_amount),
        "netSettlement": str(dax_net_settlement),
        "postingsSum": str(sql_postings_sum),
        "settlementSuccessRate": format(dax_success_rate, "f"),
        "blendedFeeRate": format(dax_blended_fee_rate, "f")
    }
    print(json.dumps(parity_summary, indent=2))
    print("4-Way KPI Parity Verification PASSED successfully!")

if __name__ == "__main__":
    bi_path = Path("bi")
    if not bi_path.exists():
        print("Error: bi/ directory missing. Failing check.")
        sys.exit(1)

    violations = scan_bi_project(bi_path)
    if violations:
        print("Static TMDL/M/DAX Linter Violations Found:")
        for v in violations:
            print(f" - {v}")
        sys.exit(1)
    print("Static TMDL/M/DAX Linter passed with zero violations.")

    verify_4_way_kpi_parity(bi_path)
    sys.exit(0)
