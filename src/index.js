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

// async function searchVeterinarians(url, env) {
//   const location = (url.searchParams.get("location") ?? "").trim();

//   if (location.length < 2 || location.length > 100) {
//     return {
//       status: 400,
//       body: { error: "Enter a valid city or ZIP code" },
//     };
//   }

//   if (!env.OSM_CONTACT_EMAIL) {
//     return {
//       status: 503,
//       body: { error: "OSM contact information is not configured" },
//     };
//   }

//   const userAgent = `FurMateVetFinder/1.0 (${env.OSM_CONTACT_EMAIL})`;

//   // Cache successful searches for 24 hours.
//   const cacheUrl = new URL("/osm-vets-cache", url.origin);
//   cacheUrl.searchParams.set("location", location.toLowerCase());

//   const cacheKey = new Request(cacheUrl.toString());
//   const cache = caches.default;
//   const cached = await cache.match(cacheKey);

//   if (cached) {
//     return {
//       status: 200,
//       body: await cached.json(),
//     };
//   }

//   // Step 1: Geocode the user's location.
//   const geocodeUrl = new URL(
//     "https://nominatim.openstreetmap.org/search"
//   );

//   geocodeUrl.searchParams.set("q", location);
//   geocodeUrl.searchParams.set("format", "jsonv2");
//   geocodeUrl.searchParams.set("limit", "1");

//   const geoResponse = await fetch(geocodeUrl, {
//     headers: {
//       "User-Agent": userAgent,
//       "Accept": "application/json",
//     },
//     signal: AbortSignal.timeout(10000),
//   });

//   if (!geoResponse.ok) {
//     return {
//       status: 502,
//       body: { error: "Location lookup unavailable" },
//     };
//   }

//   const locations = await geoResponse.json();

//   if (!locations.length) {
//     return {
//       status: 404,
//       body: { error: "Location not found" },
//     };
//   }

//   const lat = Number(locations[0].lat);
//   const lon = Number(locations[0].lon);

//   if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
//     return {
//       status: 502,
//       body: { error: "Invalid location coordinates" },
//     };
//   }

//   // Step 2: Find veterinary clinics within 10 km.
//   const overpassQuery = `
//     [out:json][timeout:12];
//     nwr["amenity"="veterinary"]
//       (around:300,${lat},${lon});
//     out center 30;
//   `;

//   const overpassResponse = await fetch(
//     "https://overpass.private.coffee/api/interpreter",
//     {
//       method: "POST",
//       headers: {
//         "User-Agent": userAgent,
//         "Content-Type": "application/x-www-form-urlencoded",
//       },
//       body: new URLSearchParams({
//         data: overpassQuery,
//       }),
//       signal: AbortSignal.timeout(15000),
//     }
//   );

//   if (!overpassResponse.ok) {
//     const errorText = await overpassResponse.text();

//     console.error(
//       "Overpass API error:",
//       {
//         status: overpassResponse.status,
//         statusText: overpassResponse.statusText,
//         body: errorText.slice(0, 500),
//       }
//     );
//     return {
//       status: 502,
//       body: { error: "Veterinary clinic service unavailable" },
//     };
//   }

//   const data = await overpassResponse.json();

//   if (data.remark) {
//     return {
//       status: 502,
//       body: { error: "Veterinary clinic query failed" },
//     };
//   }

//   // Step 3: Format results for Flutter.
//   const clinics = (data.elements ?? [])
//     .map((element) => {
//       const tags = element.tags ?? {};

//       const latitude = element.lat ?? element.center?.lat;
//       const longitude = element.lon ?? element.center?.lon;

//       if (latitude == null || longitude == null) {
//         return null;
//       }

//       const street = [
//         tags["addr:housenumber"],
//         tags["addr:street"],
//       ].filter(Boolean).join(" ");

//       const address = [
//         street,
//         tags["addr:city"],
//         tags["addr:state"],
//         tags["addr:postcode"],
//       ].filter(Boolean).join(", ");

//       const rawWebsite =
//         tags.website ?? tags["contact:website"];

//       let website = null;

//       if (rawWebsite) {
//         try {
//           const parsed = new URL(rawWebsite);
//           if (parsed.protocol === "https:") {
//             website = parsed.toString();
//           }
//         } catch {
//           // Ignore invalid websites.
//         }
//       }

//       return {
//         id: `${element.type}/${element.id}`,
//         name: tags.name ?? "Veterinary Clinic",
//         address: address || "Address not listed",
//         latitude,
//         longitude,
//         mapsUrl:
//           `https://www.openstreetmap.org/?mlat=${latitude}&mlon=${longitude}#map=16/${latitude}/${longitude}`,
//         website,
//         phone: tags.phone ?? tags["contact:phone"] ?? null,
//       };
//     })
//     .filter(Boolean)
//     .slice(0, 50);

//   const body = {
//     clinics,
//     source: "OpenStreetMap contributors",
//   };

//   await cache.put(
//     cacheKey,
//     new Response(JSON.stringify(body), {
//       headers: {
//         "Content-Type": "application/json",
//         "Cache-Control": "public, max-age=86400",
//       },
//     })
//   );

//   return {
//     status: 200,
//     body,
//   };
// }


async function searchVeterinarians(url, env) {
  const location = (
    url.searchParams.get("location") ?? ""
  ).trim();

  if (location.length < 2 || location.length > 100) {
    return {
      status: 400,
      body: { error: "Enter a valid city or ZIP code" },
    };
  }

  if (!env.GEOAPIFY_API_KEY) {
    return {
      status: 503,
      body: { error: "Geoapify API key is missing" },
    };
  }

  // Cache results for 24 hours.
  const cacheUrl = new URL("/vet-search-cache", url.origin);
  cacheUrl.searchParams.set(
    "location",
    location.toLowerCase()
  );

  const cacheKey = new Request(cacheUrl.toString());
  const cache = caches.default;
  const cached = await cache.match(cacheKey);

  if (cached) {
    return {
      status: 200,
      body: await cached.json(),
    };
  }

  // Step 1: Convert city or ZIP to coordinates.
  const geoUrl = new URL(
    "https://api.geoapify.com/v1/geocode/search"
  );

  geoUrl.searchParams.set("text", location);
  geoUrl.searchParams.set("format", "json");
  geoUrl.searchParams.set("limit", "1");
  geoUrl.searchParams.set("apiKey", env.GEOAPIFY_API_KEY);

  const geoResponse = await fetch(geoUrl, {
    signal: AbortSignal.timeout(10000),
  });

  if (!geoResponse.ok) {
    console.error("Geoapify geocoding:", geoResponse.status);
    return {
      status: 502,
      body: { error: "Location lookup failed" },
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
      body: { error: "Invalid coordinates" },
    };
  }

  // Step 2: Find veterinarians within 10 km.
  const placesUrl = new URL(
    "https://api.geoapify.com/v2/places"
  );

  placesUrl.searchParams.set(
    "categories",
    "pet.veterinary"
  );

  placesUrl.searchParams.set(
    "filter",
    `circle:${lon},${lat},10000`
  );

  placesUrl.searchParams.set(
    "bias",
    `proximity:${lon},${lat}`
  );

  placesUrl.searchParams.set("limit", "50");
  placesUrl.searchParams.set("apiKey", env.GEOAPIFY_API_KEY);

  const response = await fetch(placesUrl, {
    signal: AbortSignal.timeout(10000),
  });

  if (!response.ok) {
    console.error("Geoapify Places:", response.status);
    return {
      status: 502,
      body: { error: "Veterinary clinic search failed" },
    };
  }

  const data = await response.json();

  // Step 3: Convert response to FurMate format.
  const clinics = (data.features ?? [])
    .map((feature) => {
      const p = feature.properties ?? {};
      const coordinates = feature.geometry?.coordinates;

      const longitude = coordinates?.[0] ?? p.lon;
      const latitude = coordinates?.[1] ?? p.lat;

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
          p.formatted ?? p.address_line2 ?? "Address not listed",
        latitude,
        longitude,
        mapsUrl:
          `https://www.openstreetmap.org/?mlat=${latitude}&mlon=${longitude}#map=16/${latitude}/${longitude}`,
        website: p.website ?? null,
        phone: p.contact?.phone ?? p.phone ?? null,
      };
    })
    .filter(Boolean);

  const body = {
    clinics,
    source: "Geoapify / OpenStreetMap contributors",
  };

  // Cache failure should not prevent displaying results.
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
    console.error("Vet search cache error:", error);
  }

  return {
    status: 200,
    body,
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
        
        return jsonResponse(result.body, result.status, headers);
      } catch (error) {
        console.error("Veterinarian search failed:", error);

        if (error.name === "AbortError" || error.name === "TimeoutError") {
          return jsonResponse(
            { error: "Veterinarian service timed out" },
            504,
            headers
          );
        }
        return jsonResponse(
          { error: "Veterinarian service unavailable" },
          500,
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
};

