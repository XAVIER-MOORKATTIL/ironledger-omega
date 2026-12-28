CREATE UNIQUE INDEX IF NOT EXISTS idx_journal_entries_single_reversal ON journal_entries (tenant_id, reversal_of_entry_id) WHERE reversal_of_entry_id IS NOT NULL;

CREATE TABLE users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id),
    email TEXT NOT NULL CHECK (email = lower(email) AND position('@' in email) > 1),
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('owner', 'accountant', 'auditor')),
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, email)
);

CREATE TABLE sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id),
    user_id UUID NOT NULL,
    token_hash TEXT UNIQUE NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id) ON DELETE CASCADE
);

ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation_policy ON users
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

CREATE POLICY tenant_isolation_policy ON sessions
    USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

CREATE OR REPLACE FUNCTION resolve_tenant_by_slug(p_slug TEXT) 
RETURNS TABLE (tenant_id UUID, slug TEXT, name TEXT)
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    RETURN QUERY
    SELECT t.id, t.slug, t.name
    FROM tenants t
    WHERE lower(t.slug) = lower(p_slug)
    LIMIT 1;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION resolve_session(p_token_hash TEXT)
RETURNS TABLE (session_id UUID, tenant_id UUID, user_id UUID, email TEXT, role TEXT, expires_at TIMESTAMPTZ)
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    RETURN QUERY
    SELECT s.id, s.tenant_id, s.user_id, u.email, u.role, s.expires_at
    FROM sessions s
    JOIN users u ON (s.tenant_id, s.user_id) = (u.tenant_id, u.id)
    WHERE s.token_hash = p_token_hash
      AND s.revoked_at IS NULL
      AND s.expires_at > now()
      AND u.is_active = true
    LIMIT 1;
END;
$$ LANGUAGE plpgsql;

REVOKE ALL ON FUNCTION resolve_tenant_by_slug(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION resolve_session(TEXT) FROM PUBLIC;

DO $$ 
BEGIN 
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ironledger_app') THEN
        GRANT SELECT, INSERT, UPDATE ON users TO ironledger_app;
        GRANT SELECT, INSERT, UPDATE ON sessions TO ironledger_app;
        GRANT EXECUTE ON FUNCTION resolve_tenant_by_slug(TEXT) TO ironledger_app;
        GRANT EXECUTE ON FUNCTION resolve_session(TEXT) TO ironledger_app;
    END IF; 
END $$;
