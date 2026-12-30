# IronLedger Omega - Power BI Project (PBIP / TMDL)

This directory contains the Power BI Project (`bi/`) for IronLedger Omega, structured in open tabular model definition (TMDL) format alongside Power Query M queries and deterministic synthetic CSV fixtures.

## Local Development & Usage

1. Open **Power BI Desktop** (Free Community / Desktop edition for Windows).
2. Open the project file: `bi/IronLedgerOmega.pbip`.
3. Ensure the parameterized `DataFolder` points to the local `bi/fixtures` directory (default).
4. Explore the Star Schema data model, DAX measures, and RLS role simulation (`tenant_rls`).

## Hard Guardrails & Compliance

- **Zero Pro License / Publish to Web:** This project is designed strictly for local Power BI Desktop development and testing. No Power BI Pro cloud publishing or "Publish to Web" workflows are used or supported.
- **Zero Real Tenant Data:** All datasets under `bi/fixtures/` consist strictly of anonymized synthetic records (including 19-digit UTR strings, Excel 1900/1904 serial epochs, open/right-censored invoices, and Simpson's Paradox test cohorts).
- **Exact Numeric Precision:** All monetary amounts are stored in minor units (`BIGINT` / integer cents/paise). UTRs, account IDs, and references are explicitly typed as `type text`.
