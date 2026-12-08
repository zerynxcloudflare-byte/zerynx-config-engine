PRAGMA foreign_keys = ON;

ALTER TABLE subscriptions
ADD COLUMN country_code TEXT NOT NULL DEFAULT 'DE'
CHECK (country_code IN ('DE','GB'));

CREATE INDEX IF NOT EXISTS idx_subscriptions_country_capacity
ON subscriptions(country_code, status, expires_at, used_bytes, quota_bytes);

CREATE TRIGGER IF NOT EXISTS trg_subscriptions_country_capacity_insert
BEFORE INSERT ON subscriptions
WHEN NEW.status = 'active'
 AND NEW.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
 AND (
   SELECT COUNT(*) FROM subscriptions s
   WHERE s.country_code = NEW.country_code
     AND s.status = 'active'
     AND s.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
     AND (s.quota_bytes IS NULL OR s.used_bytes < s.quota_bytes)
 ) >= 25
BEGIN
  SELECT RAISE(ABORT, 'COUNTRY_CAPACITY_REACHED');
END;

CREATE TRIGGER IF NOT EXISTS trg_subscriptions_country_capacity_update
BEFORE UPDATE OF country_code, status, expires_at, quota_bytes, used_bytes ON subscriptions
WHEN NEW.status = 'active'
 AND NEW.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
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

CREATE TRIGGER IF NOT EXISTS trg_config_profiles_max_eight
BEFORE INSERT ON config_profiles
WHEN (SELECT COUNT(*) FROM config_profiles WHERE subscription_id = NEW.subscription_id) >= 8
BEGIN
  SELECT RAISE(ABORT, 'MAX_EIGHT_CONFIG_PROFILES');
END;

CREATE TRIGGER IF NOT EXISTS trg_config_profiles_max_eight_update
BEFORE UPDATE OF subscription_id ON config_profiles
WHEN NEW.subscription_id <> OLD.subscription_id
 AND (SELECT COUNT(*) FROM config_profiles WHERE subscription_id = NEW.subscription_id) >= 8
BEGIN
  SELECT RAISE(ABORT, 'MAX_EIGHT_CONFIG_PROFILES');
END;
