
-- Remove the placeholder test record.
DELETE FROM clinic_services
WHERE place_id = 'ACTUAL_GEOAPIFY_PLACE_ID';

-- Add a real verified clinic from Geoapify.
INSERT OR REPLACE INTO clinic_services (
  place_id,
  service,
  source_url,
  verified_at
)
VALUES (
  '514b6ab290cae755c05909ee51c94aeb4440f00103f9013c0c26d50200000092031942726f6e7a6576696c6c6520416e696d616c20436c696e6963',
  'Vaccinations',
  'https://www.bronzevillevet.com/our-services',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
);
