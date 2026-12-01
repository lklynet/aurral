CREATE TABLE sign_in_requests (
  id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL,
  return_to TEXT NOT NULL,
  code_hash TEXT UNIQUE,
  account_id TEXT REFERENCES accounts (id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

CREATE INDEX sign_in_requests_expires_idx ON sign_in_requests (expires_at);
