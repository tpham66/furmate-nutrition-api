CREATE TABLE IF NOT EXISTS clinic_service_evidence (
  place_id TEXT NOT NULL,
  service TEXT NOT NULL,
  source_url TEXT NOT NULL,
  evidence_text TEXT NOT NULL,
  detected_at TEXT NOT NULL,
  PRIMARY KEY (place_id, service)
);

CREATE INDEX IF NOT EXISTS idx_clinic_evidence_date
ON clinic_service_evidence(detected_at);
