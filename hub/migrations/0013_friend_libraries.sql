CREATE TABLE library_shares (
  id TEXT PRIMARY KEY,
  grantor_link_id TEXT NOT NULL REFERENCES links (id) ON DELETE CASCADE,
  grantee_account_id TEXT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  accepted_at INTEGER,
  UNIQUE (grantor_link_id, grantee_account_id)
);

CREATE INDEX library_shares_grantee_idx ON library_shares (grantee_account_id);
