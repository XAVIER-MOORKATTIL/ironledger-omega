CREATE EXTENSION IF NOT EXISTS btree_gist;

-- Tenants (Idempotent reconciliation)
CREATE TABLE IF NOT EXISTS tenants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at TIMESTAMPTZ DEFAULT now()
);

-- Ensure schema alignment
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='tenants' AND column_name='slug') THEN
    ALTER TABLE tenants ADD COLUMN slug TEXT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='tenants' AND column_name='name') THEN
    ALTER TABLE tenants ADD COLUMN name TEXT;
  END IF;
END $$;

ALTER TABLE tenants ALTER COLUMN slug SET NOT NULL;
ALTER TABLE tenants ALTER COLUMN name SET NOT NULL;
ALTER TABLE tenants ALTER COLUMN created_at SET DEFAULT now();
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tenants_slug_key') THEN
    ALTER TABLE tenants ADD CONSTRAINT tenants_slug_key UNIQUE (slug);
  END IF;
END $$;

-- Fiscal Periods
CREATE TABLE IF NOT EXISTS fiscal_periods (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  period_range DATERANGE NOT NULL CHECK (NOT isempty(period_range) AND NOT lower_inf(period_range) AND NOT upper_inf(period_range)),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed', 'locked')),
  closed_at TIMESTAMPTZ,
  closed_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  EXCLUDE USING gist (tenant_id WITH =, period_range WITH &&)
);

-- Accounts
CREATE TABLE IF NOT EXISTS accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  account_type TEXT NOT NULL CHECK (account_type IN ('asset', 'liability', 'equity', 'revenue', 'expense')),
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, id, currency),
  UNIQUE (tenant_id, code)
);

-- Journal Entries
CREATE TABLE IF NOT EXISTS journal_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  entry_date DATE NOT NULL,
  description TEXT NOT NULL,
  source_intake_id TEXT,
  idempotency_key TEXT,
  status TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'void_reversal')),
  reversal_of_entry_id UUID,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, idempotency_key),
  FOREIGN KEY (tenant_id, reversal_of_entry_id) REFERENCES journal_entries(tenant_id, id)
);

-- Journal Lines
CREATE TABLE IF NOT EXISTS journal_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  entry_id UUID NOT NULL,
  account_id UUID NOT NULL,
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  amount_minor BIGINT NOT NULL CHECK (amount_minor <> 0),
  memo TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, account_id, currency) REFERENCES accounts(tenant_id, id, currency) ON DELETE RESTRICT
);

-- Outbox Events
CREATE TABLE outbox_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  aggregate_type TEXT NOT NULL,
  aggregate_id UUID NOT NULL,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'dispatched', 'dead_letter')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_at TIMESTAMPTZ,
  dispatched_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox_events (status, available_at) WHERE status = 'pending';

-- Audit Events
CREATE TABLE audit_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  seq BIGINT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  payload JSONB NOT NULL,
  prev_hash TEXT NOT NULL,
  entry_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, seq),
  UNIQUE (tenant_id, entry_hash)
);


-- Triggers & Functions

-- Fiscal period enforcement
CREATE OR REPLACE FUNCTION check_fiscal_period() RETURNS TRIGGER AS $$
BEGIN
  SET search_path = public, pg_temp;
  IF NOT EXISTS (
    SELECT 1 FROM fiscal_periods 
    WHERE tenant_id = NEW.tenant_id 
    AND period_range @> NEW.entry_date 
    AND status = 'open'
  ) THEN
    RAISE EXCEPTION 'fiscal_period_closed_or_missing';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_check_fiscal_period
BEFORE INSERT ON journal_entries
FOR EACH ROW EXECUTE FUNCTION check_fiscal_period();

-- Fiscal period transition guard
CREATE OR REPLACE FUNCTION guard_fiscal_period_update() RETURNS TRIGGER AS $$
BEGIN
  SET search_path = public, pg_temp;
  IF OLD.tenant_id IS DISTINCT FROM NEW.tenant_id OR OLD.period_range IS DISTINCT FROM NEW.period_range THEN
    RAISE EXCEPTION 'fiscal_period_immutable';
  END IF;
  IF OLD.status = 'locked' AND NEW.status != 'locked' THEN
    RAISE EXCEPTION 'fiscal_period_locked';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_guard_fiscal_period_update
BEFORE UPDATE ON fiscal_periods
FOR EACH ROW EXECUTE FUNCTION guard_fiscal_period_update();

-- Append-only immutability
CREATE OR REPLACE FUNCTION enforce_immutable() RETURNS TRIGGER AS $$
BEGIN
  SET search_path = public, pg_temp;
  RAISE EXCEPTION 'ledger_table_immutable';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_journal_entries_immutable BEFORE UPDATE OR DELETE ON journal_entries FOR EACH ROW EXECUTE FUNCTION enforce_immutable();
CREATE TRIGGER trg_journal_lines_immutable BEFORE UPDATE OR DELETE ON journal_lines FOR EACH ROW EXECUTE FUNCTION enforce_immutable();
CREATE TRIGGER trg_audit_events_immutable BEFORE UPDATE OR DELETE ON audit_events FOR EACH ROW EXECUTE FUNCTION enforce_immutable();

-- Double-entry zero-sum + min-2-lines
CREATE OR REPLACE FUNCTION check_journal_balance() RETURNS TRIGGER AS $$
DECLARE
  target_tenant_id UUID;
  target_entry_id UUID;
  total_lines BIGINT;
BEGIN
  SET search_path = public, pg_temp;
  IF TG_TABLE_NAME = 'journal_entries' THEN
      target_tenant_id := NEW.tenant_id;
      target_entry_id := NEW.id;
  ELSIF TG_OP = 'DELETE' THEN
      target_tenant_id := OLD.tenant_id;
      target_entry_id := OLD.entry_id;
  ELSE
      target_tenant_id := NEW.tenant_id;
      target_entry_id := NEW.entry_id;
  END IF;

  SELECT count(*) INTO total_lines FROM journal_lines WHERE tenant_id = target_tenant_id AND entry_id = target_entry_id;
  
  IF total_lines < 2 THEN
      RAISE EXCEPTION 'unbalanced_journal_entry';
  END IF;

  IF EXISTS (SELECT 1 FROM journal_lines WHERE tenant_id = target_tenant_id AND entry_id = target_entry_id GROUP BY currency HAVING COUNT(*) < 2 OR SUM(amount_minor::numeric) <> 0) THEN
      RAISE EXCEPTION 'unbalanced_journal_entry';
  END IF;

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER trg_check_journal_balance_entries
AFTER INSERT ON journal_entries
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION check_journal_balance();

CREATE CONSTRAINT TRIGGER trg_check_journal_balance_lines
AFTER INSERT OR UPDATE OR DELETE ON journal_lines
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION check_journal_balance();

-- Hash-chained audit trail
CREATE OR REPLACE FUNCTION hash_audit_entry() RETURNS TRIGGER AS $$
DECLARE
  prev_hash_val TEXT;
  prev_seq BIGINT;
  canonical TEXT;
BEGIN
  SET search_path = public, pg_temp;
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.tenant_id::text || ':audit', 0));
  
  SELECT seq, entry_hash INTO prev_seq, prev_hash_val 
  FROM audit_events 
  WHERE tenant_id = NEW.tenant_id 
  ORDER BY seq DESC LIMIT 1;
  
  IF prev_seq IS NULL THEN
    prev_seq := 0;
    prev_hash_val := repeat('0', 64);
  END IF;
  
  NEW.seq := prev_seq + 1;
  NEW.prev_hash := prev_hash_val;
  NEW.created_at := now();
  
  canonical := NEW.prev_hash || '|' || NEW.seq::text || '|' || NEW.tenant_id::text || '|' || 
    octet_length(NEW.actor)::text || ':' || NEW.actor || '|' || octet_length(NEW.action)::text || ':' || NEW.action || '|' || 
    octet_length(NEW.entity_type)::text || ':' || NEW.entity_type || '|' || octet_length(NEW.entity_id)::text || ':' || 
    NEW.entity_id || '|' || octet_length(NEW.payload::text)::text || ':' || NEW.payload::text || '|' || 
    to_char(NEW.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"');

  NEW.entry_hash := encode(sha256(convert_to(canonical, 'UTF8')), 'hex');
  
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_hash_audit_entry
BEFORE INSERT ON audit_events
FOR EACH ROW EXECUTE FUNCTION hash_audit_entry();

-- RLS
DO $$
DECLARE
  tbls TEXT[] := ARRAY['tenants', 'fiscal_periods', 'accounts', 'journal_entries', 'journal_lines', 'outbox_events', 'audit_events'];
  t TEXT;
BEGIN
  FOREACH t IN ARRAY tbls LOOP
    EXECUTE 'ALTER TABLE ' || t || ' ENABLE ROW LEVEL SECURITY';
    EXECUTE 'ALTER TABLE ' || t || ' FORCE ROW LEVEL SECURITY';
    
    IF t = 'tenants' THEN
      EXECUTE 'CREATE POLICY tenant_policy ON ' || t || ' USING (id = NULLIF(current_setting(''app.tenant_id'', true), '''') :: uuid) WITH CHECK (id = NULLIF(current_setting(''app.tenant_id'', true), '''') :: uuid)';
    ELSE
      EXECUTE 'CREATE POLICY tenant_policy ON ' || t || ' USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''') :: uuid) WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''') :: uuid)';
    END IF;
  END LOOP;
END $$;

-- Grants
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ironledger_app') THEN
  REVOKE ALL ON schema_migrations FROM PUBLIC;
  REVOKE ALL ON tenants, fiscal_periods, accounts, outbox_events, journal_entries, journal_lines, audit_events FROM ironledger_app;
  GRANT USAGE ON SCHEMA public TO ironledger_app;
  GRANT SELECT, INSERT, UPDATE ON tenants, fiscal_periods, accounts, outbox_events TO ironledger_app;
  GRANT SELECT, INSERT ON journal_entries, journal_lines, audit_events TO ironledger_app;
END IF; END $$;
