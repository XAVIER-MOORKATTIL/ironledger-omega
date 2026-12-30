-- Read-only EXPLAIN queries for performance and buffer assertions
-- Parameter $1 represents tenant_id (UUID)

-- 1. audit_events ordered by seq for a tenant (utilizes idx_audit_events_tenant_seq)
EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
SELECT tenant_id, seq, actor, action, entity_type, entity_id, payload, prev_hash, entry_hash, created_at
FROM audit_events
WHERE tenant_id = $1
ORDER BY seq DESC
LIMIT 50;

-- 2. outbox_events pending discovery (utilizes idx_outbox_pending / idx_outbox_events_tenant_created)
EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
SELECT id, tenant_id, aggregate_type, aggregate_id, event_type, payload, status, attempts, available_at, locked_at, dispatched_at, last_error, created_at
FROM outbox_events
WHERE tenant_id = $1 AND status = 'pending'
ORDER BY available_at ASC
LIMIT 100;

-- 3. webauthn_challenges lookup (utilizes idx_webauthn_challenges_tenant_user_type)
EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
SELECT id, tenant_id, user_id, challenge, type, expires_at, used, created_at
FROM webauthn_challenges
WHERE tenant_id = $1 AND user_id = '00000000-0000-0000-0000-000000000000'::uuid AND expires_at > NOW();

