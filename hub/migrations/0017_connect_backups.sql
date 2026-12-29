CREATE TABLE connect_backups (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  instance_id TEXT NOT NULL,
  server_name TEXT NOT NULL,
  upload_id TEXT,
  size INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE INDEX connect_backups_account_idx ON connect_backups (account_id, instance_id, created_at);

CREATE TABLE connect_restores (
  token_hash TEXT PRIMARY KEY,
  user_code TEXT UNIQUE,
  server_name TEXT NOT NULL,
  account_id TEXT REFERENCES accounts (id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
