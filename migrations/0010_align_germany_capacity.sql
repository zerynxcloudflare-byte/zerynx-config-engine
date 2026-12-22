-- Align the final persisted capacity trigger with the public capacity API and release smoke test.
-- Older migrations 0007-0009 intentionally changed this limit several times; this is the final authoritative value.
DROP TRIGGER IF EXISTS trg_subscriptions_server_capacity_insert;
DROP TRIGGER IF EXISTS trg_subscriptions_server_capacity_update;

CREATE TRIGGER trg_subscriptions_server_capacity_insert
BEFORE INSERT ON subscriptions
WHEN NEW.status = 'active'
 AND NEW.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
 AND (SELECT COUNT(*) FROM subscriptions s
      WHERE s.server_code = NEW.server_code AND s.status = 'active'
        AND s.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
        AND (s.quota_bytes IS NULL OR s.used_bytes < s.quota_bytes))
     >= CASE NEW.server_code WHEN 'DE' THEN 2 WHEN 'GB' THEN 5 WHEN 'US' THEN 10 WHEN 'TR' THEN 20 END
BEGIN
  SELECT RAISE(ABORT, 'SERVER_CAPACITY_REACHED');
END;

CREATE TRIGGER trg_subscriptions_server_capacity_update
BEFORE UPDATE OF server_code, status, expires_at, quota_bytes, used_bytes ON subscriptions
WHEN NEW.status = 'active'
 AND NEW.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
 AND (NEW.server_code <> OLD.server_code OR NEW.status <> OLD.status
      OR NEW.expires_at <> OLD.expires_at OR NEW.quota_bytes IS NOT OLD.quota_bytes
      OR NEW.used_bytes < OLD.used_bytes)
 AND (SELECT COUNT(*) FROM subscriptions s
      WHERE s.server_code = NEW.server_code AND s.id <> NEW.id
        AND s.status = 'active' AND s.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
        AND (s.quota_bytes IS NULL OR s.used_bytes < s.quota_bytes))
     >= CASE NEW.server_code WHEN 'DE' THEN 2 WHEN 'GB' THEN 5 WHEN 'US' THEN 10 WHEN 'TR' THEN 20 END
BEGIN
  SELECT RAISE(ABORT, 'SERVER_CAPACITY_REACHED');
END;
