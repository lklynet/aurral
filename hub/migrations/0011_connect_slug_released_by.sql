ALTER TABLE connect_slugs ADD COLUMN released_by TEXT REFERENCES accounts (id) ON DELETE SET NULL;
