CREATE TABLE IF NOT EXISTS us_vet_cells (
  id TEXT PRIMARY KEY,
  region TEXT NOT NULL,
  west REAL NOT NULL,
  south REAL NOT NULL,
  east REAL NOT NULL,
  north REAL NOT NULL,
  depth INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  failure_count INTEGER NOT NULL DEFAULT 0,
  clinics_seen INTEGER NOT NULL DEFAULT 0,
  checked_at TEXT,
  next_attempt_at TEXT,
  last_error TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_us_vet_cells_pending
ON us_vet_cells(status, next_attempt_at, depth);
