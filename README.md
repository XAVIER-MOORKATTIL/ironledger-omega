# IronLedger Omega

Double-entry ledger, CSV/XLSX intake and reconciliation, Benford/anomaly forensics, and hash-chained audit logging.

- `apps/api`: Express + TypeScript API (`pg`, `mongodb`, `helmet`, Python worker runner)
- `apps/web`: React + Vite CSP-strict SPA (served statically by Express from `apps/web/dist`)
- `services/py-worker`: Stdlib-only Python 3.11+ worker (`pyproject.toml`, `python -m ironledger_worker --mode <mode>`)
- `db/postgres` & `db/mongo`: SQL migrations, RLS provisioning, and MongoDB index setup
- `tools/ast_guards.py`: Static security and numeric-precision guardrails

## Local Setup

1. Copy `.env.example` to `.env` and populate your database and origin values:
   - `NODE_ENV`, `PORT`, `APP_ORIGIN`, `LOG_LEVEL`
   - `DATABASE_URL`, `DATABASE_ADMIN_URL` (PostgreSQL)
   - `MONGODB_URI`, `MONGODB_DB_NAME` (MongoDB)
2. Install Node dependencies:
   - `npm --prefix apps/api ci`
   - `npm --prefix apps/web ci`
3. Install the Python worker into a virtual environment:
   - `python -m venv .venv`
   - Activate `.venv`, then `pip install ./services/py-worker`
4. Bootstrap databases:
   - PostgreSQL: `node db/postgres/migrate.mjs`
   - MongoDB: `node db/mongo/setup.mjs`

## Validation Checks

```bash
python tools/ast_guards.py --self-test
python tools/ast_guards.py
python -m ironledger_worker --mode ping
npm --prefix apps/api run typecheck && npm --prefix apps/api run build
npm --prefix apps/web run typecheck && npm --prefix apps/web run build
```

## Docker

```bash
docker build -t ironledger-omega:ci .
docker run --rm -p 10000:10000 --env-file .env -e NODE_ENV=production ironledger-omega:ci
```

Health endpoints:
- `GET /healthz`: process liveness (`200`)
- `GET /readyz`: PostgreSQL, MongoDB, and Python worker readiness (`200` when all dependencies pass, `503` otherwise)