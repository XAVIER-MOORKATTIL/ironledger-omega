# IronLedger Omega (Phase 0)

## Local Development
1. Clone the repo.
2. `npm install` (apps/api and apps/web).
3. `python -m venv .venv` and `pip install -r services/py-worker/requirements.txt`.
4. Copy `.env.example` to `.env` and fill in local connection strings.

## Validations
Run `python tools/ast_guards.py` before any commit.

## Database Bootstrap
- MongoDB: `node db/mongo/setup.mjs`
- Postgres: `node db/postgres/migrate.mjs`

## Docker
`docker build -t ironledger .`
