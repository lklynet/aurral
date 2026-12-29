CREATE INDEX IF NOT EXISTS links_instance_account_idx
  ON links (instance_id, account_id, linked_at)
  WHERE account_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS connect_auth_codes_expires_idx
  ON connect_auth_codes (expires_at);

CREATE INDEX IF NOT EXISTS connect_client_tokens_expires_idx
  ON connect_client_tokens (expires_at);
