-- Repair the delete counter trigger on databases where migration 0002
-- may already have been applied. Replacing the trigger is safe and repeatable.
DROP TRIGGER IF EXISTS trg_usage_event_delete;

CREATE TRIGGER trg_usage_event_delete
AFTER DELETE ON usage_events
BEGIN
  UPDATE subscriptions
  SET used_bytes = MAX(0, used_bytes - OLD.upload_bytes - OLD.download_bytes),
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE id = OLD.subscription_id;
END;
