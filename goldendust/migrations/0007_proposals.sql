-- Staff proposals made in /team. Every save adds a new version (same ref, version + 1); nothing is overwritten.
-- config_version = the admin rates the price was worked out with, so a saved proposal keeps its price.
CREATE TABLE IF NOT EXISTS proposals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ref TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  created_by TEXT NOT NULL DEFAULT '',
  client TEXT NOT NULL DEFAULT '',
  lang TEXT NOT NULL DEFAULT 'en',
  total REAL,
  config_version INTEGER,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS proposals_ref ON proposals (ref);
-- One row per Gemini request from /team: for the hourly cap and to see what it costs (tokens in/out, incl. thinking).
CREATE TABLE IF NOT EXISTS ai_calls (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, model TEXT, tokens_in INTEGER, tokens_out INTEGER);
