ALTER TABLE subscriptions ADD COLUMN owner_ip_hash TEXT;
CREATE INDEX IF NOT EXISTS idx_subscriptions_owner_ip ON subscriptions(owner_ip_hash,status);
