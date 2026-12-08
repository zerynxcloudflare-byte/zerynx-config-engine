UPDATE subscriptions SET download_bytes = used_bytes WHERE upload_bytes = 0 AND download_bytes = 0 AND used_bytes > 0;
