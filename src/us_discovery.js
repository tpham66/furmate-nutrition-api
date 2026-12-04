import {
  upsertDiscoveredVetClinics,
} from "./clinic_verification.js";

const PAGE_SIZE = 100;
const CELLS_PER_RUN = 5;
const MAX_SPLIT_DEPTH = 5;

function formatClinic(feature) {
  const p = feature?.properties ?? {};
  const coords = feature?.geometry?.coordinates;

  const latitude = Number(coords?.[1] ?? p.lat);
  const longitude = Number(coords?.[0] ?? p.lon);

  // Broad search boxes also cover some neighboring countries.
  if (String(p.country_code ?? "").toLowerCase() !== "us") {
    return null;
  }

  if (
    !p.place_id ||
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude)
  ) return null;

  let website = null;
  const raw = p.website ?? p.contact?.website;

  if (typeof raw === "string") {
    try {
      const parsed = new URL(raw);

      if (
        parsed.protocol === "https:" ||
        parsed.protocol === "http:"
      ) {
        website = parsed.href;
      }
    } catch {}
  }

  return {
    id: p.place_id,
    name: p.name ?? "Veterinary Clinic",
    address:
      p.formatted ??
      p.address_line2 ??
      "Address not listed",
    website,
  };
}

async function requestCell(cell, env) {
  const url = new URL(
    "https://api.geoapify.com/v2/places"
  );

  url.searchParams.set(
    "categories",
    "pet.veterinary"
  );

  url.searchParams.set(
    "filter",
    `rect:${cell.west},${cell.south},${cell.east},${cell.north}`
  );

  url.searchParams.set("limit", String(PAGE_SIZE));
  url.searchParams.set("apiKey", env.GEOAPIFY_API_KEY);

  const response = await fetch(url, {
    signal: AbortSignal.timeout(12000),
  });

  if (!response.ok) {
    throw new Error(
      `Geoapify Places HTTP ${response.status}`
    );
  }

  const data = await response.json();

  if (!Array.isArray(data.features)) {
    throw new Error("Unexpected Geoapify response");
  }

  return data.features;
}

async function splitCell(cell, env) {
  const midLon = (cell.west + cell.east) / 2;
  const midLat = (cell.south + cell.north) / 2;

  const bounds = [
    [cell.west, cell.south, midLon, midLat],
    [midLon, cell.south, cell.east, midLat],
    [cell.west, midLat, midLon, cell.north],
    [midLon, midLat, cell.east, cell.north],
  ];

  const statements = bounds.map(
    ([w, s, e, n], i) =>
      env.VET_DB.prepare(`
        INSERT OR IGNORE INTO us_vet_cells
        (id, region, west, south, east, north, depth, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')
      `).bind(
        `${cell.id}.${i}`,
        cell.region,
        w, s, e, n,
        cell.depth + 1
      )
  );

  statements.push(
    env.VET_DB.prepare(`
      UPDATE us_vet_cells
      SET status = 'split',
          checked_at = CURRENT_TIMESTAMP,
          clinics_seen = ?,
          last_error = NULL,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).bind(cell.clinics_seen, cell.id)
  );

  await env.VET_DB.batch(statements);
}

export async function processNationwideVetDiscovery(env) {
  if (!env.VET_DB || !env.GEOAPIFY_API_KEY) {
    throw new Error(
      "VET_DB and GEOAPIFY_API_KEY are required"
    );
  }

  const { results: cells = [] } =
    await env.VET_DB.prepare(`
      SELECT *
      FROM us_vet_cells
      WHERE (
        status = 'pending'
        OR (
          status = 'retry'
          AND next_attempt_at <= CURRENT_TIMESTAMP
        )
        OR (
          status = 'processing'
          AND updated_at < datetime('now', '-30 minutes')
        )
      )
      ORDER BY
        CASE
            WHEN id LIKE 'CONUS:12:5%' THEN 0
            WHEN region = 'CONUS' THEN 1
            WHEN region = 'HAWAII' THEN 2
            ELSE 3
        END,
        depth DESC,
        id
        LIMIT ?
    `)
      .bind(CELLS_PER_RUN)
      .all();

  let processed = 0;
  let clinicsSeen = 0;
  let subdivided = 0;

  for (const cell of cells) {
    // Prevent overlapping scheduled runs from
    // processing the same cell simultaneously.
    const claimed = await env.VET_DB.prepare(`
      UPDATE us_vet_cells
      SET status = 'processing',
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
        AND (
          status = 'pending'
          OR (
            status = 'retry'
            AND next_attempt_at <= CURRENT_TIMESTAMP
          )
          OR (
            status = 'processing'
            AND updated_at < datetime('now', '-30 minutes')
          )
        )
    `).bind(cell.id).run();

    if ((claimed.meta?.changes ?? 0) !== 1) {
      continue;
    }

    try {
      const features = await requestCell(cell, env);

      const clinics = features
        .map(formatClinic)
        .filter(Boolean);

      await upsertDiscoveredVetClinics(clinics, env);

      // A full page suggests the cell may contain
      // more clinics than the API returned.
      if (
        features.length >= PAGE_SIZE &&
        cell.depth < MAX_SPLIT_DEPTH
      ) {
        await splitCell(
          { ...cell, clinics_seen: clinics.length },
          env
        );
        subdivided++;
      } else {
        const status =
          features.length >= PAGE_SIZE
            ? "saturated"
            : "done";

        await env.VET_DB.prepare(`
          UPDATE us_vet_cells
          SET status = ?,
              clinics_seen = ?,
              checked_at = CURRENT_TIMESTAMP,
              updated_at = CURRENT_TIMESTAMP,
              last_error = NULL
          WHERE id = ?
        `)
          .bind(status, clinics.length, cell.id)
          .run();
      }

      processed++;
      clinicsSeen += clinics.length;

      console.log("US vet cell processed:", {
        cell: cell.id,
        returned: features.length,
        usClinics: clinics.length,
      });
    } catch (error) {
      const attempts = cell.failure_count + 1;

      await env.VET_DB.prepare(`
        UPDATE us_vet_cells
        SET status = ?,
            failure_count = ?,
            next_attempt_at =
              datetime('now', '+1 day'),
            last_error = ?,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `)
        .bind(
          attempts >= 3 ? "failed" : "retry",
          attempts,
          String(error).slice(0, 200),
          cell.id
        )
        .run();

      console.error(
        "US vet cell failed:",
        cell.id,
        String(error)
      );
    }
  }

  const summary = {
    processed,
    clinicsSeen,
    subdivided,
  };

  console.log("US discovery batch:", summary);

  return summary;
}
