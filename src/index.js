/**
 * Welcome to Cloudflare Workers! This is your first worker.
 *
 * - Run `npm run dev` in your terminal to start a development server
 * - Open a browser tab at http://localhost:8787/ to see your worker in action
 * - Run `npm run deploy` to publish your worker
 *
 * Learn more at https://developers.cloudflare.com/workers/
 */


import { createRemoteJWKSet, jwtVerify } from "jose";
import {
  processClinicVerification,
  upsertDiscoveredVetClinics,
} from "./clinic_verification.js";
import {
  processNationwideVetDiscovery,
} from "./us_discovery.js";

const PROJECT_ID = "furmate-b50c4";

const JWKS = createRemoteJWKSet(
  new URL(
    "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com"
  )
);

function corsHeaders(origin) {
  const allowedOrigins = [
    "https://furmate-b50c4.web.app",
    "https://furmate-b50c4.firebaseapp.com",
  ];

  // Allow local Flutter development.
  const isLocalhost =
    /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin);

  return {
    "Access-Control-Allow-Origin":
      allowedOrigins.includes(origin) || isLocalhost
        ? origin
        : "https://furmate-b50c4.web.app",
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "GET, PUT, OPTIONS",
    "Access-Control-Allow-Headers":
      "Authorization, Content-Type",
  };
}

function jsonResponse(data, status, headers) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...headers,
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

async function applyVetSpecialties(
  body,
  requestedServices,
  env
) {
  const clinics = body.clinics ?? [];

  const selected = requestedServices.filter(
    (service) => service !== "General Vet"
  );

  if (selected.length === 0) {
    return {
      ...body,
      clinics,
      requestedServices,
      specialtyFilteringAvailable: true,
    };
  }

  if (!env.VET_DB) {
    throw new Error("VET_DB binding is missing");
  }

  const ids = [
    ...new Set(
      clinics.map((clinic) => clinic.id).filter(Boolean)
    ),
  ];

  if (ids.length === 0) {
    return {
      ...body,
      clinics,
      requestedServices,
      specialtyFilteringAvailable: true,
      verifiedMatchCount: 0,
      websiteListedMatchCount: 0,
    };
  }

  const reviewedCutoff = new Date(
    Date.now() - 180 * 86400000
  ).toISOString();

  const observedCutoff = new Date(
    Date.now() - 90 * 86400000
  ).toISOString();

  const BATCH_SIZE = 45;
  const results = [];

  for (let i = 0; i < ids.length; i += BATCH_SIZE) {
    const batchIds = ids.slice(i, i + BATCH_SIZE);
    const placeholders = batchIds.map(() => "?").join(",");

    const response = await env.VET_DB.prepare(`
      SELECT
        place_id, service, source_url,
        verified_at AS checked_at,
        'reviewed' AS evidence_type
      FROM clinic_services
      WHERE place_id IN (${placeholders})
        AND verified_at >= ?

      UNION ALL

      SELECT
        place_id, service, source_url,
        detected_at AS checked_at,
        'website-listed' AS evidence_type
      FROM clinic_service_evidence
      WHERE place_id IN (${placeholders})
        AND detected_at >= ?
    `)
      .bind(
        ...batchIds,
        reviewedCutoff,
        ...batchIds,
        observedCutoff
      )
      .all();

    results.push(...(response.results ?? []));
  }

  const byClinic = new Map();

  for (const record of results) {
    if (!byClinic.has(record.place_id)) {
      byClinic.set(record.place_id, []);
    }

    byClinic.get(record.place_id).push(record);
  }

  const enriched = clinics.map((clinic) => {
    const records = byClinic.get(clinic.id) ?? [];

    const services = [
      ...new Set(records.map((r) => r.service)),
    ];

    const allDocumented = selected.every(
      (service) => services.includes(service)
    );

    const allReviewed = selected.every(
      (service) =>
        records.some(
          (r) =>
            r.service === service &&
            r.evidence_type === "reviewed"
        )
    );

    const specialtyMatch = !allDocumented
      ? "unverified"
      : allReviewed
        ? "verified"
        : "website-listed";

    return {
      ...clinic,
      services,

      // Existing Flutter compatibility.
      // Here true means some service evidence exists,
      // not independent clinical verification.
      servicesVerified: records.length > 0,

      specialtyMatch,

      serviceSources: records.map((r) => ({
        service: r.service,
        url: r.source_url,
        checkedAt: r.checked_at,
        type: r.evidence_type,
      })),
    };
  });

  const rank = {
    verified: 0,
    "website-listed": 1,
    unverified: 2,
  };

  enriched.sort(
    (a, b) =>
      rank[a.specialtyMatch] -
      rank[b.specialtyMatch]
  );

  return {
    ...body,
    clinics: enriched,
    requestedServices,
    specialtyFilteringAvailable: true,

    verifiedMatchCount: enriched.filter(
      (clinic) =>
        clinic.specialtyMatch === "verified"
    ).length,

    websiteListedMatchCount: enriched.filter(
      (clinic) =>
        clinic.specialtyMatch === "website-listed"
    ).length,
  };
}

async function saveDiscoveredClinics(clinics, env) {
  if (!env.VET_DB || clinics.length === 0) return;

  const statements = clinics
    .filter((clinic) => clinic.id && clinic.name)
    .map((clinic) =>
      env.VET_DB.prepare(`
        INSERT INTO vet_clinics (
          place_id, name, address, website
        )
        VALUES (?, ?, ?, ?)
        ON CONFLICT(place_id) DO UPDATE SET
          name = excluded.name,
          address = excluded.address,
          website = COALESCE(
            excluded.website,
            vet_clinics.website
          )
      `).bind(
        clinic.id,
        clinic.name,
        clinic.address,
        clinic.website ?? null
      )
    );

  if (statements.length > 0) {
    await env.VET_DB.batch(statements);
  }
}

async function searchVeterinarians(url, env) {
  const location = (
    url.searchParams.get("location") ?? ""
  ).trim();

  const supportedServices = new Set([
    "General Vet",
    "Vaccinations",
    "Emergency",
    "Low-Cost Care",
    "Spay / Neuter",
    "Dental Care",
  ]);

  const requestedServices = [
    ...new Set(
      (url.searchParams.get("services") ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    ),
  ];

  if (location.length < 2 || location.length > 100) {
    return {
      status: 400,
      body: { error: "Enter a valid city or ZIP code" },
    };
  }

  if (requestedServices.some(
    (s) => !supportedServices.has(s)
  )) {
    return {
      status: 400,
      body: { error: "Unsupported service filter" },
    };
  }

  if (!env.GEOAPIFY_API_KEY) {
    return {
      status: 503,
      body: { error: "Geoapify API key is not configured" },
    };
  }

  // Cache location results independently of selected services.
  const cacheUrl = new URL(
    "/geoapify-vets-cache-v4",
    url.origin
  );
  cacheUrl.searchParams.set(
    "location",
    location.toLowerCase()
  );

  const cacheKey = new Request(cacheUrl.toString());
  const cache = caches.default;

  try {
    const cached = await cache.match(cacheKey);

    if (cached) {
      return {
        status: 200,
        body: await applyVetSpecialties(
          await cached.json(),
          requestedServices,
          env
        ),
      };
    }
  } catch (error) {
    console.warn("Cache read failed:", error);
  }

  // Step 1: Geocode the city or ZIP code.
  const geocodeUrl = new URL(
    "https://api.geoapify.com/v1/geocode/search"
  );

  geocodeUrl.searchParams.set("text", location);
  geocodeUrl.searchParams.set("format", "json");
  geocodeUrl.searchParams.set("limit", "1");
  geocodeUrl.searchParams.set(
    "apiKey",
    env.GEOAPIFY_API_KEY
  );

  const geoResponse = await fetch(geocodeUrl, {
    signal: AbortSignal.timeout(10000),
  });

  if (!geoResponse.ok) {
    return {
      status: 502,
      body: { error: "Location lookup unavailable" },
    };
  }

  const geoData = await geoResponse.json();
  const place = geoData.results?.[0];

  if (!place) {
    return {
      status: 404,
      body: { error: "Location not found" },
    };
  }

  const lat = Number(place.lat);
  const lon = Number(place.lon);

  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    return {
      status: 502,
      body: { error: "Invalid location coordinates" },
    };
  }

  // Step 2: Find veterinary clinics within 10 km.
  const radii = (place.result_type === 'state') ? [null] : [10000, 25000, 50000]; // 10 km, 25 km, 50 km
  
  let placesData = { features: [] };
  let searchRadius = null;

  for (const radius of radii) {
    const placesUrl = new URL(
      "https://api.geoapify.com/v2/places"
    );

    placesUrl.searchParams.set(
      "categories",
      "pet.veterinary"
    );

    if (place.result_type === 'state') {
      if (!place.place_id) {
        return {
          status: 422,
          body: {
            error: "Unable to determine state boundary.",
          },
        };
      }
      placesUrl.searchParams.set("filter", `place:${place.place_id}`);
    } else {
      // Expand the search radius until we find at least one clinic.
      placesUrl.searchParams.set("filter", `circle:${lon},${lat},${radius}`);
      searchRadius = radius / 1000; // Convert to km for logging
    }
    placesUrl.searchParams.set("bias", `proximity:${lon},${lat}`);
    placesUrl.searchParams.set("limit", "100");
    placesUrl.searchParams.set(
      "apiKey",
      env.GEOAPIFY_API_KEY
    );

    const placesResponse = await fetch(placesUrl, {
      signal: AbortSignal.timeout(10000),
    });

    if (!placesResponse.ok) {
      return {
        status: 502,
        body: { error: "Veterinarian search unavailable" },
      };
    }

    placesData = await placesResponse.json();

    if ((placesData.features ?? []).length > 0) {
      break; // Found clinics, no need to expand radius further
    }
  }

  // Step 3: Format clinics for Flutter.
  const clinics = (placesData.features ?? [])
    .map((feature) => {
      const p = feature.properties ?? {};
      const coords = feature.geometry?.coordinates;

      const latitude = Number(coords?.[1] ?? p.lat);
      const longitude = Number(coords?.[0] ?? p.lon);

      if (
        !Number.isFinite(latitude) ||
        !Number.isFinite(longitude)
      ) {
        return null;
      }

      return {
        id: p.place_id ?? `${latitude},${longitude}`,
        name: p.name ?? "Veterinary Clinic",
        address:
          p.formatted ??
          p.address_line2 ??
          "Address not listed",
        latitude,
        longitude,
        mapsUrl:
          `https://www.openstreetmap.org/?mlat=${latitude}` +
          `&mlon=${longitude}#map=16/${latitude}/${longitude}`,
        website: p.website ?? null,
        phone: p.contact?.phone ?? p.phone ?? null,

        // Geoapify does not confirm these specialties.
        services: [],
        servicesVerified: false,
      };
    })
    .filter(Boolean);

  await upsertDiscoveredVetClinics(clinics, env);

  try {
    await saveDiscoveredClinics(clinics, env);
  } catch (error) {
    console.error("Clinic discovery save failed:", error);
  }

  const body = {
    clinics,
    source: "Geoapify / OpenStreetMap contributors",
    resolvedLocation: place.formatted ?? location,
    searchRadius,
    locationType: place.result_type ?? null,
  };

  try {
    await cache.put(
      cacheKey,
      new Response(JSON.stringify(body), {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "public, max-age=86400",
        },
      })
    );
  } catch (error) {
    console.warn("Cache write failed:", error);
  }

  return {
    status: 200,
    body: await applyVetSpecialties(body, requestedServices, env)
  };
}

async function verifyUser(request) {
  const authorization = request.headers.get("Authorization");

  if (!authorization?.startsWith("Bearer ")) {
    throw new Error("Missing authentication token");
  }

  const token = authorization.substring(7);

  const { payload } = await jwtVerify(token, JWKS, {
    algorithms: ["RS256"],
    issuer: `https://securetoken.google.com/${PROJECT_ID}`,
    audience: PROJECT_ID,
  });

  if (
    !payload.sub ||
    typeof payload.sub !== "string" ||
    payload.sub.length > 128 ||
    typeof payload.auth_time !== "number" ||
    payload.auth_time > Date.now() / 1000
  ) {
    throw new Error("Invalid Firebase token");
  }

  return payload.sub;
}

// USDA search results use nutrient values per 100 g.
// Return null if no reliable kcal value is available.
function getCalories(food) {
  const nutrients = food.foodNutrients ?? [];

  for (const id of [1008, 2048, 2047]) {
    const nutrient = nutrients.find((item) => {
      const nutrientId =
        item.nutrientId ?? item.nutrient?.id;
      const unit =
        item.unitName ?? item.nutrient?.unitName;

      return Number(nutrientId) === id &&
        String(unit ?? "").toUpperCase() === "KCAL";
    });

    const value = nutrient?.value ?? nutrient?.amount;

    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
  }

  return null;
}

async function handleImage(request, env, key) {
  if (request.method === "PUT") {
    const maxSize = 5 * 1024 * 1024;

    const contentLength = Number(
      request.headers.get("Content-Length") || 0
    );

    if (contentLength > maxSize) {
      return Response.json(
        { error: "Image exceeds 5 MB" },
        { status: 413 }
      );
    }

    const bytes = await request.arrayBuffer();

    if (bytes.byteLength === 0 ||
        bytes.byteLength > maxSize) {
      return Response.json(
        { error: "Image must be between 1 byte and 5 MB" },
        { status: 413 }
      );
    }

    const b = new Uint8Array(bytes);

    const isJpeg =
      b.length >= 3 &&
      b[0] === 0xff &&
      b[1] === 0xd8 &&
      b[2] === 0xff;

    const isPng =
      b.length >= 8 &&
      b[0] === 0x89 &&
      b[1] === 0x50 &&
      b[2] === 0x4e &&
      b[3] === 0x47 &&
      b[4] === 0x0d &&
      b[5] === 0x0a &&
      b[6] === 0x1a &&
      b[7] === 0x0a;

    const isWebp =
      b.length >= 12 &&
      String.fromCharCode(...b.slice(0, 4)) === "RIFF" &&
      String.fromCharCode(...b.slice(8, 12)) === "WEBP";

    const contentType = isJpeg
      ? "image/jpeg"
      : isPng
        ? "image/png"
        : isWebp
          ? "image/webp"
          : null;

    if (!contentType) {
      return Response.json(
        { error: "Only JPEG, PNG and WebP are supported" },
        { status: 415 }
      );
    }

    await env.PET_IMAGES.put(key, bytes, {
      httpMetadata: { contentType },
    });

    return Response.json({
      imagePath: key,
      message: "Image saved successfully",
    });
  }

  if (request.method === "GET") {
    const object = await env.PET_IMAGES.get(key);

    if (!object) {
      return Response.json(
        { error: "Image not found" },
        { status: 404 }
      );
    }

    return new Response(object.body, {
      headers: {
        "Content-Type":
          object.httpMetadata?.contentType ||
          "application/octet-stream",
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  return Response.json(
    { error: "Method not allowed" },
    {
      status: 405,
      headers: { Allow: "GET, PUT" },
    }
  );
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const headers = corsHeaders(request.headers.get("Origin") ?? "");

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers,
      });
    }
		
    const petMatch = url.pathname.match(
      /^\/api\/pets\/([A-Za-z0-9_-]{1,128})\/image$/
    );

    const isUserProfile =
      url.pathname === "/api/users/me/image";

    if (petMatch || isUserProfile) {
      let uid;

      try {
        uid = await verifyUser(request);
      } catch {
        return jsonResponse(
          { error: "Unauthorized" },
          401,
          headers
        );
      }

      const key = isUserProfile
        ? `users/${uid}/profile/avatar`
        : `users/${uid}/pets/${petMatch[1]}/profile`;

      try {
        const response = await handleImage(
          request,
          env,
          key
        );

        // Add CORS headers to the original response.
        const responseHeaders = new Headers(response.headers);

        for (const [name, value] of Object.entries(headers)) {
          responseHeaders.set(name, value);
        }

        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers: responseHeaders,
        });
      } catch (error) {
        console.error("Image request failed:", error);

        return jsonResponse(
          { error: "Image service unavailable" },
          500,
          headers
        );
      }
    }

    if (
      request.method !== "GET" ||
      url.pathname !== "/api/nutrition/search" && 
      url.pathname !== "/api/vets/search"
    ) {
      return jsonResponse(
        { error: "Not found" },
        404,
        headers
      );
    }

    try {
      await verifyUser(request);
    } catch {
      return jsonResponse(
        { error: "Unauthorized" },
        401,
        headers
      );
    }

    if (url.pathname === "/api/vets/search") {
      try {
        const result = await searchVeterinarians(url, env);

        return jsonResponse(
          result.body,
          result.status,
          headers
        );
      } catch (error) {
        console.error("Veterinarian search failed:", error);

        const timedOut =
          error?.name === "TimeoutError" ||
          error?.name === "AbortError";

        return jsonResponse(
          {
            error: timedOut
              ? "Veterinarian service timed out"
              : "Veterinarian service unavailable",
          },
          timedOut ? 504 : 500,
          headers
        );
      }
    }

    const query = (url.searchParams.get("q") ?? "").trim();

    if (query.length < 2 || query.length > 80) {
      return jsonResponse(
        { error: "Enter a food name between 2 and 80 characters" },
        400,
        headers
      );
    }

    if (!env.USDA_API_KEY) {
      return jsonResponse(
        { error: "USDA API key is not configured" },
        500,
        headers
      );
    }

    const usdaUrl = new URL(
      "https://api.nal.usda.gov/fdc/v1/foods/search"
    );

    usdaUrl.searchParams.set("api_key", env.USDA_API_KEY);

    try {
      const response = await fetch(usdaUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          query,
          pageSize: 10,
        }),
        signal: AbortSignal.timeout(10000),
      });

      if (!response.ok) {
        return jsonResponse(
          { error: "Nutrition provider is temporarily unavailable" },
          502,
          headers
        );
      }

      const data = await response.json();

      const foods = (data.foods ?? []).map((food) => ({
        id: food.fdcId,
        name: food.description,
        brand: food.brandOwner ?? food.brandName ?? "",
        dataType: food.dataType ?? "",
        kcalPer100g: getCalories(food),
      }));

      return jsonResponse({ foods }, 200, headers);
    } catch {
      return jsonResponse(
        { error: "Unable to retrieve nutrition information" },
        502,
        headers
      );
    }
  },
  
  async scheduled(controller, env, ctx) {
    switch (controller.cron) {
      case "0 2 * * *":
        ctx.waitUntil(
          processNationwideVetDiscovery(env)
        );
        break;

      case "0 * * * *":
        ctx.waitUntil(
          processClinicVerification(env)
        );
        break;

      default:
        console.log(
          "Unknown schedule:",
          controller.cron
        );
    }
  },

};