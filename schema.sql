CREATE TABLE IF NOT EXISTS clinic_services (
  place_id TEXT NOT NULL,
  service TEXT NOT NULL,
  source_url TEXT NOT NULL,
  verified_at TEXT NOT NULL,
  PRIMARY KEY (place_id, service)
);

CREATE INDEX IF NOT EXISTS idx_clinic_services_place
ON clinic_services(place_id);
