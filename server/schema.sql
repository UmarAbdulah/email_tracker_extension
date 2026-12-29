-- Optional: the worker creates these tables by itself on first use.
CREATE TABLE IF NOT EXISTS emails (
  id TEXT PRIMARY KEY,
  recipients TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '',
  sent_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  hidden INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS opens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email_id TEXT NOT NULL,
  opened_at INTEGER NOT NULL,
  client TEXT, country TEXT, city TEXT, ua TEXT, fp TEXT
);
CREATE INDEX IF NOT EXISTS idx_opens_email ON opens (email_id, opened_at);
CREATE INDEX IF NOT EXISTS idx_emails_sent ON emails (sent_at);
