PRAGMA foreign_keys = ON;

ALTER TABLE subscriptions ADD COLUMN server_code TEXT NOT NULL DEFAULT 'DE'
  CHECK (server_code IN ('DE','GB','US','TR'));
ALTER TABLE subscriptions ADD COLUMN unlimited_expiry INTEGER NOT NULL DEFAULT 0
  CHECK (unlimited_expiry IN (0,1));

UPDATE subscriptions SET server_code = CASE country_code WHEN 'GB' THEN 'GB' ELSE 'DE' END;

DROP TRIGGER IF EXISTS trg_subscription_plan_quota_insert;
DROP TRIGGER IF EXISTS trg_subscription_plan_quota_update;
DROP TRIGGER IF EXISTS trg_subscription_seven_day_expiry_insert;
DROP TRIGGER IF EXISTS trg_subscription_seven_day_expiry_update;
DROP TRIGGER IF EXISTS trg_subscriptions_country_capacity_insert;
DROP TRIGGER IF EXISTS trg_subscriptions_country_capacity_update;

CREATE INDEX IF NOT EXISTS idx_subscriptions_server_capacity
ON subscriptions(server_code, status, expires_at, used_bytes, quota_bytes);

CREATE TRIGGER trg_subscription_plan_quota_insert
BEFORE INSERT ON subscriptions
WHEN (NEW.unlimited_expiry = 0 AND NEW.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
      AND NEW.quota_bytes IS NULL)
  OR (NEW.unlimited_expiry = 0 AND NEW.server_code = 'DE' AND NEW.quota_bytes <> 536870912000)
  OR (NEW.unlimited_expiry = 0 AND NEW.server_code = 'GB' AND NEW.quota_bytes <> 53687091200)
  OR (NEW.unlimited_expiry = 0 AND NEW.server_code = 'US' AND NEW.quota_bytes <> 32212254720)
  OR (NEW.unlimited_expiry = 0 AND NEW.server_code = 'TR' AND NEW.quota_bytes <> 16106127360)
  OR (NEW.unlimited_expiry = 1 AND NEW.expires_at < '9999-01-01T00:00:00.000Z')
BEGIN
  SELECT RAISE(ABORT, 'SERVER_PLAN_QUOTA_MISMATCH');
END;

CREATE TRIGGER trg_subscription_plan_quota_update
BEFORE UPDATE OF server_code, quota_bytes, unlimited_expiry, expires_at ON subscriptions
WHEN (NEW.unlimited_expiry = 0 AND NEW.quota_bytes IS NULL)
  OR (NEW.unlimited_expiry = 0 AND NEW.server_code = 'DE' AND NEW.quota_bytes <> 536870912000)
  OR (NEW.unlimited_expiry = 0 AND NEW.server_code = 'GB' AND NEW.quota_bytes <> 53687091200)
  OR (NEW.unlimited_expiry = 0 AND NEW.server_code = 'US' AND NEW.quota_bytes <> 32212254720)
  OR (NEW.unlimited_expiry = 0 AND NEW.server_code = 'TR' AND NEW.quota_bytes <> 16106127360)
  OR (NEW.unlimited_expiry = 1 AND NEW.expires_at < '9999-01-01T00:00:00.000Z')
BEGIN
  SELECT RAISE(ABORT, 'SERVER_PLAN_QUOTA_MISMATCH');
END;

CREATE TRIGGER trg_subscriptions_server_capacity_insert
BEFORE INSERT ON subscriptions
WHEN NEW.status = 'active'
 AND NEW.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
 AND (SELECT COUNT(*) FROM subscriptions s
      WHERE s.server_code = NEW.server_code AND s.status = 'active'
        AND s.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
        AND (s.quota_bytes IS NULL OR s.used_bytes < s.quota_bytes))
     >= CASE NEW.server_code WHEN 'DE' THEN 5 WHEN 'GB' THEN 5 WHEN 'US' THEN 10 WHEN 'TR' THEN 20 END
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
     >= CASE NEW.server_code WHEN 'DE' THEN 5 WHEN 'GB' THEN 5 WHEN 'US' THEN 10 WHEN 'TR' THEN 20 END
BEGIN
  SELECT RAISE(ABORT, 'SERVER_CAPACITY_REACHED');
END;
