CREATE TABLE IF NOT EXISTS vet_clinics (
  place_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  address TEXT,
  website TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  last_checked_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_vet_clinics_status
ON vet_clinics(status);
