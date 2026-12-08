-- Usage increases can only reduce the number of active-capacity slots.
-- Do not block normal metering when a subscription reaches its quota.
DROP TRIGGER IF EXISTS trg_subscriptions_country_capacity_update;

CREATE TRIGGER trg_subscriptions_country_capacity_update
BEFORE UPDATE OF country_code, status, expires_at, quota_bytes, used_bytes ON subscriptions
WHEN NEW.status = 'active'
 AND NEW.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
 AND (
   NEW.country_code <> OLD.country_code
   OR NEW.status <> OLD.status
   OR NEW.expires_at <> OLD.expires_at
   OR NEW.quota_bytes IS NOT OLD.quota_bytes
   OR NEW.used_bytes < OLD.used_bytes
 )
 AND (
   SELECT COUNT(*) FROM subscriptions s
   WHERE s.country_code = NEW.country_code
     AND s.id <> NEW.id
     AND s.status = 'active'
     AND s.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
     AND (s.quota_bytes IS NULL OR s.used_bytes < s.quota_bytes)
 ) >= 25
BEGIN
  SELECT RAISE(ABORT, 'COUNTRY_CAPACITY_REACHED');
END;
