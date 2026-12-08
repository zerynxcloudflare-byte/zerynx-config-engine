-- Keep the subscription byte counter transactionally aligned with accepted usage events.
-- INSERT OR IGNORE prevents duplicate event IDs from being counted twice.
CREATE TRIGGER IF NOT EXISTS trg_usage_event_insert
AFTER INSERT ON usage_events
BEGIN
  UPDATE subscriptions
  SET used_bytes = used_bytes + NEW.upload_bytes + NEW.download_bytes,
      last_usage_at = CASE
        WHEN last_usage_at IS NULL OR NEW.occurred_at > last_usage_at THEN NEW.occurred_at
        ELSE last_usage_at
      END,
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE id = NEW.subscription_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_usage_event_delete
AFTER DELETE ON usage_events
BEGIN
  UPDATE subscriptions
  SET used_bytes = MAX(0, used_bytes - OLD.upload_bytes - OLD.download_bytes),
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE id = OLD.subscription_id;
END;
