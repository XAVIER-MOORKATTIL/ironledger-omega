#!/usr/bin/env bash
set -euo pipefail
umask 077

WORK="$(mktemp -d)"
cleanup() {
  rm -rf "$WORK"
}
trap cleanup EXIT

MODE_VAL="drill"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode)
      if [[ $# -lt 2 || -z "$2" ]]; then
        echo "ERROR: --mode requires a value (drill|backup)." >&2
        exit 1
      fi
      MODE_VAL="$2"
      shift 2
      ;;
    *)
      echo "ERROR: Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

for bin in pg_dump pg_restore psql mongodump mongorestore age age-keygen node; do
  if ! command -v "$bin" >/dev/null 2>&1; then
    echo "ERROR: Required binary missing from PATH: $bin" >&2
    exit 1
  fi
done

check_pg_version() {
  local db_url="$1"
  local label="$2"
  local server_num
  if ! server_num="$(psql "$db_url" -v ON_ERROR_STOP=1 -Atqc "SHOW server_version_num")"; then
    echo "ERROR: Failed to query PostgreSQL server_version_num for $label." >&2
    exit 1
  fi
  if [[ ! "$server_num" =~ ^[0-9]+$ ]] || (( server_num < 10000 )); then
    echo "ERROR: Unexpected server_version_num for $label: $server_num" >&2
    exit 1
  fi
  local server_major=$(( server_num / 10000 ))
  local dump_ver_raw
  dump_ver_raw="$(pg_dump --version)"
  local dump_major
  dump_major="$(printf '%s\n' "$dump_ver_raw" | grep -oE '[0-9]+(\.[0-9]+)?' | head -n 1 | cut -d. -f1)"
  if [[ ! "$dump_major" =~ ^[0-9]+$ ]]; then
    echo "ERROR: Could not parse pg_dump major version from: $dump_ver_raw" >&2
    exit 1
  fi
  echo "PG version check ($label): server_major=$server_major pg_dump_major=$dump_major" >&2
  if (( dump_major < server_major )); then
    echo "ERROR: pg_dump ($dump_major) is older than server ($server_major) for $label." >&2
    exit 1
  fi
}

assert_encrypted_archive() {
  local archive="$1"
  shift
  if [[ ! -s "$archive" ]]; then
    echo "ERROR: Encrypted archive missing or empty: $archive" >&2
    exit 1
  fi
  local marker
  for marker in "$@"; do
    if grep -a -F -q "$marker" "$archive"; then
      echo "ERROR: Plaintext marker '$marker' detected inside encrypted archive: $archive" >&2
      exit 1
    fi
  done
}

if [[ "$MODE_VAL" == "drill" ]]; then
  for var in SOURCE_PG_URL SCRATCH_PG_URL SOURCE_MONGO_URI SCRATCH_MONGO_URI; do
    if [[ -z "${!var:-}" ]]; then
      echo "ERROR: Missing required environment variable: $var" >&2
      exit 1
    fi
  done
  export SOURCE_MONGO_DB="${SOURCE_MONGO_DB:-ironledger_source}"
  export SCRATCH_MONGO_DB="${SCRATCH_MONGO_DB:-ironledger_scratch}"
  export REQUIRE_NONEMPTY="${REQUIRE_NONEMPTY:-0}"
  export PG_REPORT_PATH="$WORK/pg_report.json"
  export MONGO_REPORT_PATH="$WORK/mongo_report.json"

  check_pg_version "$SOURCE_PG_URL" "source"
  check_pg_version "$SCRATCH_PG_URL" "scratch"

  AGE_KEY_FILE="$WORK/drill.key"
  age-keygen -o "$AGE_KEY_FILE" >/dev/null 2>&1
  RECIPIENT="$(age-keygen -y "$AGE_KEY_FILE")"

  PG_DUMP_AGE="$WORK/pg.dump.age"
  pg_dump --format=custom --no-owner --no-privileges "$SOURCE_PG_URL" | age -r "$RECIPIENT" -o "$PG_DUMP_AGE"
  assert_encrypted_archive "$PG_DUMP_AGE" "CREATE TABLE" "audit_events" "journal_lines"

  age -d -i "$AGE_KEY_FILE" "$PG_DUMP_AGE" | pg_restore --clean --if-exists --no-owner --no-privileges --dbname="$SCRATCH_PG_URL"

  node -e '
    const fs = require("fs");
    const path = require("path");
    const { createRequire } = require("module");
    const apiRequire = createRequire(path.resolve("apps/api/package.json"));
    const { Pool } = apiRequire("pg");
    const src = new Pool({ connectionString: process.env.SOURCE_PG_URL });
    const scr = new Pool({ connectionString: process.env.SCRATCH_PG_URL });
    const requireNonEmpty = process.env.REQUIRE_NONEMPTY === "1";
    async function run() {
      try {
        const tables = ["tenants", "accounts", "fiscal_periods", "journal_entries", "journal_lines", "audit_events", "outbox_events"];
        const counts = {};
        for (const t of tables) {
          const s = Number((await src.query(`SELECT COUNT(*)::text AS c FROM ${t}`)).rows[0].c);
          const d = Number((await scr.query(`SELECT COUNT(*)::text AS c FROM ${t}`)).rows[0].c);
          if (s !== d) throw new Error(`PG row count mismatch on ${t}: source=${s} scratch=${d}`);
          if (requireNonEmpty && s === 0) throw new Error(`PG source table ${t} is empty during non-empty drill`);
          counts[t] = { source: s, scratch: d };
        }
        const sums = await scr.query("SELECT currency, SUM(amount_minor)::text AS net FROM journal_lines GROUP BY currency ORDER BY currency");
        const currencyNet = {};
        for (const r of sums.rows) {
          currencyNet[r.currency] = r.net;
          if (r.net !== "0") throw new Error(`Zero-sum invariant violated for ${r.currency}: net=${r.net}`);
        }
        fs.writeFileSync(process.env.PG_REPORT_PATH, JSON.stringify({ tables: counts, currencyNet }));
      } finally {
        await src.end();
        await scr.end();
      }
    }
    run().catch((e) => { console.error(e.message || e); process.exit(1); });
  '

  MONGO_DUMP_AGE="$WORK/mongo.archive.gz.age"
  mongodump --uri="$SOURCE_MONGO_URI" --db="$SOURCE_MONGO_DB" --archive --gzip | age -r "$RECIPIENT" -o "$MONGO_DUMP_AGE"
  assert_encrypted_archive "$MONGO_DUMP_AGE" "raw_intakes" "webhook_delivery_logs"

  age -d -i "$AGE_KEY_FILE" "$MONGO_DUMP_AGE" | mongorestore --uri="$SCRATCH_MONGO_URI" --archive --gzip --drop --nsFrom="${SOURCE_MONGO_DB}.*" --nsTo="${SCRATCH_MONGO_DB}.*"

  node -e '
    const fs = require("fs");
    const path = require("path");
    const { createRequire } = require("module");
    const apiRequire = createRequire(path.resolve("apps/api/package.json"));
    const { MongoClient } = apiRequire("mongodb");
    const scClient = new MongoClient(process.env.SOURCE_MONGO_URI);
    const stClient = new MongoClient(process.env.SCRATCH_MONGO_URI);
    const requireNonEmpty = process.env.REQUIRE_NONEMPTY === "1";
    async function runMongo() {
      try {
        await scClient.connect();
        await stClient.connect();
        const srcDb = scClient.db(process.env.SOURCE_MONGO_DB);
        const scrDb = stClient.db(process.env.SCRATCH_MONGO_DB);
        const srcNames = (await srcDb.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).sort();
        const scrNames = (await scrDb.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).sort();
        if (JSON.stringify(srcNames) !== JSON.stringify(scrNames)) {
          throw new Error(`Mongo collection set mismatch: source=${JSON.stringify(srcNames)} scratch=${JSON.stringify(scrNames)}`);
        }
        if (requireNonEmpty && srcNames.length === 0) {
          throw new Error("Mongo source database has no collections during non-empty drill");
        }
        const counts = {};
        for (const name of srcNames) {
          const s = await srcDb.collection(name).countDocuments();
          const d = await scrDb.collection(name).countDocuments();
          if (s !== d) throw new Error(`Mongo doc count mismatch on ${name}: source=${s} scratch=${d}`);
          if (requireNonEmpty && s === 0) throw new Error(`Mongo source collection ${name} is empty during non-empty drill`);
          counts[name] = { source: s, scratch: d };
        }
        fs.writeFileSync(process.env.MONGO_REPORT_PATH, JSON.stringify({ collections: counts }));
      } finally {
        await scClient.close();
        await stClient.close();
      }
    }
    runMongo().catch((e) => { console.error(e.message || e); process.exit(1); });
  '

  node -e '
    const fs = require("fs");
    const report = {
      status: "drill_passed",
      pg: JSON.parse(fs.readFileSync(process.env.PG_REPORT_PATH, "utf8")),
      mongo: JSON.parse(fs.readFileSync(process.env.MONGO_REPORT_PATH, "utf8"))
    };
    console.log(JSON.stringify(report, null, 2));
  '

elif [[ "$MODE_VAL" == "backup" ]]; then
  for var in AGE_RECIPIENT MIGRATION_DATABASE_URL MONGO_URI OUT_DIR; do
    if [[ -z "${!var:-}" ]]; then
      echo "ERROR: Missing required environment variable for backup mode: $var" >&2
      exit 1
    fi
  done
  SOURCE_MONGO_DB="${SOURCE_MONGO_DB:-ironledger}"
  check_pg_version "$MIGRATION_DATABASE_URL" "backup-source"

  mkdir -p "$OUT_DIR"
  pg_dump --format=custom --no-owner --no-privileges "$MIGRATION_DATABASE_URL" | age -r "$AGE_RECIPIENT" -o "$OUT_DIR/pg.dump.age"
  assert_encrypted_archive "$OUT_DIR/pg.dump.age" "CREATE TABLE" "audit_events" "journal_lines"

  mongodump --uri="$MONGO_URI" --db="$SOURCE_MONGO_DB" --archive --gzip | age -r "$AGE_RECIPIENT" -o "$OUT_DIR/mongo.archive.gz.age"
  assert_encrypted_archive "$OUT_DIR/mongo.archive.gz.age" "raw_intakes" "webhook_delivery_logs"

  (cd "$OUT_DIR" && sha256sum pg.dump.age mongo.archive.gz.age > SHA256SUMS.txt)
  echo '{"status":"backup_completed"}'
else
  echo "ERROR: Unknown mode '$MODE_VAL' (expected 'drill' or 'backup')." >&2
  exit 1
fi