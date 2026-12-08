CREATE TRIGGER IF NOT EXISTS trg_subscription_plan_quota_insert
BEFORE INSERT ON subscriptions
WHEN NEW.quota_bytes IS NULL
  OR (NEW.country_code = 'DE' AND NEW.quota_bytes <> 107374182400)
  OR (NEW.country_code = 'GB' AND NEW.quota_bytes <> 53687091200)
BEGIN
  SELECT RAISE(ABORT, 'COUNTRY_QUOTA_MISMATCH');
END;

CREATE TRIGGER IF NOT EXISTS trg_subscription_plan_quota_update
BEFORE UPDATE OF country_code, quota_bytes ON subscriptions
WHEN NEW.quota_bytes IS NULL
  OR (NEW.country_code = 'DE' AND NEW.quota_bytes <> 107374182400)
  OR (NEW.country_code = 'GB' AND NEW.quota_bytes <> 53687091200)
BEGIN
  SELECT RAISE(ABORT, 'COUNTRY_QUOTA_MISMATCH');
END;

CREATE TRIGGER IF NOT EXISTS trg_subscription_seven_day_expiry_insert
BEFORE INSERT ON subscriptions
WHEN ABS((julianday(NEW.expires_at) - julianday(NEW.created_at)) - 7.0) > 0.02
BEGIN
  SELECT RAISE(ABORT, 'SUBSCRIPTION_MUST_EXPIRE_IN_SEVEN_DAYS');
END;

CREATE TRIGGER IF NOT EXISTS trg_subscription_seven_day_expiry_update
BEFORE UPDATE OF expires_at ON subscriptions
WHEN ABS((julianday(NEW.expires_at) - julianday(NEW.created_at)) - 7.0) > 0.02
BEGIN
  SELECT RAISE(ABORT, 'SUBSCRIPTION_MUST_EXPIRE_IN_SEVEN_DAYS');
END;
