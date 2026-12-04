// FurMate Vet Finder: Geoapify search, location-radius filtering,
// D1 specialty evidence, and result sorting.
import { upsertDiscoveredVetClinics } from "./clinic_verification.js";

const ALLOWED_RADII_MILES = new Set([10, 20, 50, 100]);
const SUPPORTED_SERVICES = new Set([
  "General Vet", // Accepted for backward compatibility with older app clients.
  "Vaccinations",
  "Emergency",
  "Low-Cost Care",
  "Spay / Neuter",
  "Dental Care",
]);
const KM_PER_MILE = 1.609344;
const GEOAPIFY_LIMIT = 100;

function distanceKm(lat1, lon1, lat2, lon2) {
  const rad = (degrees) => degrees * Math.PI / 180;
  const dLat = rad(lat2 - lat1);
  const dLon = rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) *
    Math.sin(dLon / 2) ** 2;
  return 6371.0088 * 2 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, a))));
}

// Priority: 1) number of documented requested services,
// 2) straight-line distance, 3) clinic name A–Z.
function sortClinics(clinics, selectedServices) {
  const matchCount = (clinic) => selectedServices.reduce(
    (sum, service) => sum + Number((clinic.services ?? []).includes(service)),
    0
  );
  const km = (clinic) =>
    typeof clinic.distanceKm === "number" && Number.isFinite(clinic.distanceKm)
      ? clinic.distanceKm
      : Infinity;

  return [...clinics].sort((a, b) =>
    (matchCount(b) - matchCount(a)) ||
    (km(a) - km(b)) ||
    String(a.name ?? "").localeCompare(String(b.name ?? ""), "en", {
      sensitivity: "base",
    }) ||
    String(a.id ?? "").localeCompare(String(b.id ?? ""))
  );
}

async function applyVetSpecialties(body, requestedServices, env) {
  const clinics = body.clinics ?? [];
  const selected = requestedServices.filter((service) => service !== "General Vet");

  if (selected.length === 0) {
    return {
      ...body,
      clinics: sortClinics(clinics, []),
      requestedServices,
      specialtyFilteringAvailable: true,
      verifiedMatchCount: 0,
      websiteListedMatchCount: 0,
    };
  }

  if (!env.VET_DB) throw new Error("VET_DB binding is missing");

  const ids = [...new Set(clinics.map((clinic) => clinic.id).filter(Boolean))];
  if (ids.length === 0) {
    return {
      ...body,
      clinics: [],
      requestedServices,
      specialtyFilteringAvailable: true,
      verifiedMatchCount: 0,
      websiteListedMatchCount: 0,
    };
  }

  const reviewedCutoff = new Date(Date.now() - 180 * 86400000).toISOString();
  const observedCutoff = new Date(Date.now() - 90 * 86400000).toISOString();
  const records = [];
  const BATCH_SIZE = 45;

  for (let i = 0; i < ids.length; i += BATCH_SIZE) {
    const batchIds = ids.slice(i, i + BATCH_SIZE);
    const placeholders = batchIds.map(() => "?").join(",");
    const response = await env.VET_DB.prepare(`
      SELECT place_id, service, source_url,
             verified_at AS checked_at, 'reviewed' AS evidence_type
      FROM clinic_services
      WHERE place_id IN (${placeholders}) AND verified_at >= ?
      UNION ALL
      SELECT place_id, service, source_url,
             detected_at AS checked_at, 'website-listed' AS evidence_type
      FROM clinic_service_evidence
      WHERE place_id IN (${placeholders}) AND detected_at >= ?
    `).bind(...batchIds, reviewedCutoff, ...batchIds, observedCutoff).all();
    records.push(...(response.results ?? []));
  }

  const byClinic = new Map();
  for (const record of records) {
    if (!byClinic.has(record.place_id)) byClinic.set(record.place_id, []);
    byClinic.get(record.place_id).push(record);
  }

  const enriched = clinics.map((clinic) => {
    const evidence = byClinic.get(clinic.id) ?? [];
    const services = [...new Set(evidence.map((row) => row.service))];
    const documented = selected.every((service) => services.includes(service));
    const reviewed = selected.every((service) =>
      evidence.some((row) => row.service === service && row.evidence_type === "reviewed")
    );

    return {
      ...clinic,
      services,
      servicesVerified: evidence.length > 0, // Some evidence exists; not independent verification.
      specialtyMatch: !documented ? "unverified" : reviewed ? "verified" : "website-listed",
      matchedServicesCount: selected.filter((service) => services.includes(service)).length,
      serviceSources: evidence.map((row) => ({
        service: row.service,
        url: row.source_url,
        checkedAt: row.checked_at,
        type: row.evidence_type,
      })),
    };
  });

  const sorted = sortClinics(enriched, selected);
  return {
    ...body,
    clinics: sorted,
    requestedServices,
    specialtyFilteringAvailable: true,
    verifiedMatchCount: sorted.filter((clinic) => clinic.specialtyMatch === "verified").length,
    websiteListedMatchCount: sorted.filter((clinic) => clinic.specialtyMatch === "website-listed").length,
  };
}

export async function searchVeterinarians(url, env) {
  const rawRadius = url.searchParams.get("radiusMiles");
  const radiusMiles = rawRadius === null ? 20 : Number(rawRadius);
  if (!ALLOWED_RADII_MILES.has(radiusMiles)) {
    return { status: 400, body: { error: "Choose 10, 20, 50, or 100 miles" } };
  }
  const radiusMeters = Math.round(radiusMiles * 1609.344);
  const location = (url.searchParams.get("location") ?? "").trim();
  const requestedServices = [...new Set(
    (url.searchParams.get("services") ?? "").split(",").map((s) => s.trim()).filter(Boolean)
  )];

  if (location.length < 2 || location.length > 100) {
    return { status: 400, body: { error: "Enter a valid city or ZIP code" } };
  }
  if (requestedServices.some((service) => !SUPPORTED_SERVICES.has(service))) {
    return { status: 400, body: { error: "Unsupported service filter" } };
  }
  if (!env.GEOAPIFY_API_KEY) {
    return { status: 503, body: { error: "Geoapify API key is not configured" } };
  }

  // Cache only raw geographic results. Specialty evidence is read fresh from D1.
  // v6 intentionally invalidates old cached responses that lacked distanceKm.
  const cacheUrl = new URL("/geoapify-vets-cache-v6", url.origin);
  cacheUrl.searchParams.set("location", location.toLowerCase());
  cacheUrl.searchParams.set("radiusMiles", String(radiusMiles));
  const cacheKey = new Request(cacheUrl.toString());
  const cache = caches.default;

  try {
    const cached = await cache.match(cacheKey);
    if (cached) {
      return {
        status: 200,
        body: await applyVetSpecialties(await cached.json(), requestedServices, env),
      };
    }
  } catch (error) {
    console.warn("Vet search cache read failed:", error);
  }

  const geocodeUrl = new URL("https://api.geoapify.com/v1/geocode/search");
  geocodeUrl.searchParams.set("text", location);
  geocodeUrl.searchParams.set("format", "json");
  geocodeUrl.searchParams.set("limit", "1");
  geocodeUrl.searchParams.set("apiKey", env.GEOAPIFY_API_KEY);

  const geoResponse = await fetch(geocodeUrl, {
    signal: AbortSignal.timeout(10000),
  });
  if (!geoResponse.ok) {
    return { status: 502, body: { error: "Location lookup unavailable" } };
  }
  const geoData = await geoResponse.json();
  const place = geoData.results?.[0];
  if (!place) return { status: 404, body: { error: "Location not found" } };

  // A state-centroid radius is not a state-wide search; make that explicit.
  if (place.result_type === "state") {
    return {
      status: 400,
      body: { error: "Enter a city or ZIP code to search by distance, not a whole state" },
    };
  }

  const lat = Number(place.lat);
  const lon = Number(place.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    return { status: 502, body: { error: "Invalid location coordinates" } };
  }

  // Single user-selected radius; never silently expand it.
  const placesUrl = new URL("https://api.geoapify.com/v2/places");
  placesUrl.searchParams.set("categories", "pet.veterinary");
  placesUrl.searchParams.set("filter", `circle:${lon},${lat},${radiusMeters}`);
  placesUrl.searchParams.set("bias", `proximity:${lon},${lat}`);
  placesUrl.searchParams.set("limit", String(GEOAPIFY_LIMIT));
  placesUrl.searchParams.set("apiKey", env.GEOAPIFY_API_KEY);

  const placesResponse = await fetch(placesUrl, {
    signal: AbortSignal.timeout(10000),
  });
  if (!placesResponse.ok) {
    console.warn("Geoapify Places response:", placesResponse.status);
    return { status: 502, body: { error: "Veterinarian search unavailable" } };
  }
  const placesData = await placesResponse.json();
  if (!Array.isArray(placesData.features)) {
    return { status: 502, body: { error: "Invalid veterinarian search response" } };
  }

  const seen = new Set();
  const clinics = placesData.features.map((feature) => {
    const p = feature.properties ?? {};
    const coords = feature.geometry?.coordinates;
    const latitude = Number(coords?.[1] ?? p.lat);
    const longitude = Number(coords?.[0] ?? p.lon);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;

    const id = p.place_id ?? `${latitude},${longitude}`;
    if (seen.has(id)) return null;
    seen.add(id);

    const km = distanceKm(lat, lon, latitude, longitude);
    return {
      id,
      name: p.name ?? "Veterinary Clinic",
      address: p.formatted ?? p.address_line2 ?? "Address not listed",
      latitude,
      longitude,
      distanceKm: km,
      distanceMiles: km / KM_PER_MILE,
      mapsUrl: `https://www.openstreetmap.org/?mlat=${latitude}` +
        `&mlon=${longitude}#map=16/${latitude}/${longitude}`,
      website: p.website ?? null,
      phone: p.contact?.phone ?? p.phone ?? null,
      services: [],
      servicesVerified: false,
    };
  }).filter(Boolean).filter((clinic) => clinic.distanceMiles <= radiusMiles + 0.02);

  // A failed D1 discovery write should not prevent users from seeing search results.
  try {
    await upsertDiscoveredVetClinics(clinics, env);
  } catch (error) {
    console.error("Clinic discovery save failed:", error);
  }

  const body = {
    clinics,
    source: "Geoapify / OpenStreetMap contributors",
    resolvedLocation: place.formatted ?? location,
    searchRadius: radiusMeters / 1000, // Backward-compatible field in km.
    radiusMiles,
    locationType: place.result_type ?? null,
    resultLimitReached: placesData.features.length >= GEOAPIFY_LIMIT,
  };

  try {
    await cache.put(cacheKey, new Response(JSON.stringify(body), {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "public, max-age=86400",
      },
    }));
  } catch (error) {
    console.warn("Vet search cache write failed:", error);
  }

  return { status: 200, body: await applyVetSpecialties(body, requestedServices, env) };
}
