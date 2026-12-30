-- 0006_phase3_passkeys_sse_webhooks.sql
-- All tenant-scoped tables MUST have ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY, and strict tenant_policy

CREATE TABLE IF NOT EXISTS webauthn_credentials (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    credential_id TEXT NOT NULL UNIQUE,
    public_key BYTEA NOT NULL,
    counter BIGINT NOT NULL DEFAULT 0,
    device_type TEXT NOT NULL DEFAULT 'singleDevice',
    backed_up BOOLEAN NOT NULL DEFAULT false,
    transports TEXT[],
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_used_at TIMESTAMPTZ
);

ALTER TABLE webauthn_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE webauthn_credentials FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_policy ON webauthn_credentials;
CREATE POLICY tenant_policy ON webauthn_credentials
    FOR ALL
    TO PUBLIC
    USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

CREATE TABLE IF NOT EXISTS webauthn_challenges (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    user_id UUID REFERENCES users(id) ON DELETE CASCADE,
    challenge TEXT NOT NULL UNIQUE,
    type TEXT NOT NULL, -- 'register' or 'login'
    expires_at TIMESTAMPTZ NOT NULL,
    used BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_webauthn_challenges_tenant_user_type ON webauthn_challenges (tenant_id, user_id, type);
ALTER TABLE webauthn_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE webauthn_challenges FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_policy ON webauthn_challenges;
CREATE POLICY tenant_policy ON webauthn_challenges
    FOR ALL
    TO PUBLIC
    USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);


CREATE TABLE IF NOT EXISTS api_rate_limits (
    key TEXT NOT NULL,
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    window_start TIMESTAMPTZ NOT NULL,
    request_count INT NOT NULL DEFAULT 1,
    PRIMARY KEY (tenant_id, key, window_start)
);

ALTER TABLE api_rate_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE api_rate_limits FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_policy ON api_rate_limits;
CREATE POLICY tenant_policy ON api_rate_limits
    FOR ALL
    TO PUBLIC
    USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

CREATE TABLE IF NOT EXISTS webhook_endpoints (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    url TEXT NOT NULL,
    secret_encrypted TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'closed', -- 'closed', 'open', 'half_open'
    failure_count INT NOT NULL DEFAULT 0,
    next_probe_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE webhook_endpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_endpoints FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_policy ON webhook_endpoints;
CREATE POLICY tenant_policy ON webhook_endpoints
    FOR ALL
    TO PUBLIC
    USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

CREATE TABLE IF NOT EXISTS webhook_dlq (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    endpoint_id UUID NOT NULL REFERENCES webhook_endpoints(id) ON DELETE CASCADE,
    event_id UUID NOT NULL,
    payload JSONB NOT NULL,
    last_error TEXT NOT NULL,
    attempts INT NOT NULL,
    replay_audit_meta JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE webhook_dlq ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_dlq FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_policy ON webhook_dlq;
CREATE POLICY tenant_policy ON webhook_dlq
    FOR ALL
    TO PUBLIC
    USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

CREATE TABLE IF NOT EXISTS idempotency_keys (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    key_hash TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    response_status INT NOT NULL,
    response_body JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, key_hash)
);

ALTER TABLE idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE idempotency_keys FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_policy ON idempotency_keys;
CREATE POLICY tenant_policy ON idempotency_keys
    FOR ALL
    TO PUBLIC
    USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- Monotonic cursor indexes for SSE replay
CREATE INDEX IF NOT EXISTS idx_audit_events_tenant_seq ON audit_events (tenant_id, seq);
CREATE INDEX IF NOT EXISTS idx_outbox_events_tenant_created ON outbox_events (tenant_id, created_at, id);


-- Fix 1: consume_login_challenge
CREATE OR REPLACE FUNCTION consume_login_challenge(p_challenge_id UUID)
RETURNS TABLE (tenant_id UUID, user_id UUID, challenge TEXT)
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
BEGIN
    RETURN QUERY
    UPDATE webauthn_challenges
    SET used = true
    WHERE id = p_challenge_id
      AND type = 'login'
      AND used = false
      AND expires_at > now()
    RETURNING webauthn_challenges.tenant_id, webauthn_challenges.user_id, webauthn_challenges.challenge;
END;
$$ LANGUAGE plpgsql;

REVOKE ALL ON FUNCTION consume_login_challenge(UUID) FROM PUBLIC;
DO $$ 
BEGIN 
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ironledger_app') THEN
        GRANT EXECUTE ON FUNCTION consume_login_challenge(UUID) TO ironledger_app;
    END IF; 
END $$;

-- Recursive CTE audit-chain verifier function
CREATE OR REPLACE FUNCTION verify_audit_chain(p_tenant_id UUID)
RETURNS TABLE (
    is_valid BOOLEAN,
    broken_seq BIGINT,
    total_checked BIGINT
) AS $$
DECLARE
    v_prev_hash TEXT := '0000000000000000000000000000000000000000000000000000000000000000';
    v_row RECORD;
    v_computed TEXT;
    v_checked BIGINT := 0;
    v_canonical TEXT;
BEGIN
    IF p_tenant_id IS DISTINCT FROM NULLIF(current_setting('app.tenant_id', true), '')::uuid THEN
        RAISE EXCEPTION 'tenant_mismatch';
    END IF;

    FOR v_row IN 
        SELECT seq, tenant_id, actor, action, entity_type, entity_id, payload, prev_hash, entry_hash, created_at
        FROM audit_events
        WHERE tenant_id = p_tenant_id
        ORDER BY seq ASC
    LOOP
        IF v_row.prev_hash IS DISTINCT FROM v_prev_hash THEN
            RETURN QUERY SELECT FALSE, v_row.seq, v_checked;
            RETURN;
        END IF;
        
        v_canonical := v_row.prev_hash || '|' || v_row.seq::text || '|' || v_row.tenant_id::text || '|' || 
            octet_length(v_row.actor)::text || ':' || v_row.actor || '|' || 
            octet_length(v_row.action)::text || ':' || v_row.action || '|' || 
            octet_length(v_row.entity_type)::text || ':' || v_row.entity_type || '|' || 
            octet_length(v_row.entity_id)::text || ':' || v_row.entity_id || '|' || 
            octet_length(v_row.payload::text)::text || ':' || v_row.payload::text || '|' || 
            to_char(v_row.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"');

        v_computed := encode(sha256(convert_to(v_canonical, 'UTF8')), 'hex');
        
        IF v_computed IS DISTINCT FROM v_row.entry_hash THEN
            RETURN QUERY SELECT FALSE, v_row.seq, v_checked;
            RETURN;
        END IF;
        
        v_prev_hash := v_row.entry_hash;
        v_checked := v_checked + 1;
    END LOOP;
    
    RETURN QUERY SELECT TRUE, NULL::BIGINT, v_checked;
END;
$$ LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_catalog;

-- Least-privilege grants for ironledger_app (matching 0003/0005 convention)
REVOKE ALL ON FUNCTION verify_audit_chain(UUID) FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ironledger_app') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON webauthn_credentials, webauthn_challenges, api_rate_limits, webhook_endpoints TO ironledger_app;
        GRANT SELECT, INSERT, UPDATE ON webhook_dlq, idempotency_keys TO ironledger_app;
        GRANT EXECUTE ON FUNCTION verify_audit_chain(UUID) TO ironledger_app;
    END IF;
END $$;
