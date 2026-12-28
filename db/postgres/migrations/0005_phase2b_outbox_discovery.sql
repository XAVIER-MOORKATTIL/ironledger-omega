SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION resolve_pending_outbox_tenants(p_limit INTEGER DEFAULT 25)
RETURNS TABLE (tenant_id UUID)
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  RETURN QUERY
  SELECT sub.tenant_id
  FROM (
    SELECT oe.tenant_id, min(oe.available_at) AS next_available
    FROM outbox_events oe
    WHERE oe.status = 'pending'
      AND oe.available_at <= now()
      AND (oe.locked_at IS NULL OR oe.locked_at < now() - interval '60 seconds')
    GROUP BY oe.tenant_id
    ORDER BY next_available ASC
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 25), 100))
  ) sub;
END;
$$ LANGUAGE plpgsql;

REVOKE ALL ON FUNCTION resolve_pending_outbox_tenants(INTEGER) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ironledger_app') THEN
    GRANT EXECUTE ON FUNCTION resolve_pending_outbox_tenants(INTEGER) TO ironledger_app;
  END IF;
END $$;