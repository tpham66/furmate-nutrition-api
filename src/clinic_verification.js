import robotsParser from "robots-parser";

const BOT = "FurMateVetFinder";
const MAX_CLINICS_PER_RUN = 10;
const MAX_HTML_BYTES = 220_000;
const MAX_ROBOTS_BYTES = 40_000;
const MAX_PAGES_PER_CLINIC = 4;

// Automatic website evidence, not independent verification.
// Do not infer Low-Cost Care from website keywords.
const RULES = [
  {
    service: "Vaccinations",
    phrase: /\b(?:pet\s+vaccinations?|vaccination\s+services?|vaccines?\s+for\s+(?:dogs|cats|pets)|vaccination\s+and\s+immunization)\b/i,
    heading: /\b(?:vaccinations?|immunizations?)\b/i,
  },
  {
    service: "Dental Care",
    phrase: /\b(?:pet\s+dental\s+(?:care|cleaning|services?)|veterinary\s+dentistry|dental\s+cleanings?\s+for\s+(?:dogs|cats|pets))\b/i,
    heading: /\b(?:dental\s+(?:care|services?|cleaning)|dentistry)\b/i,
  },
  {
    service: "Spay / Neuter",
    phrase: /\b(?:spay\s*(?:and|&)\s*neuter|spaying\s*(?:and|&)\s*neutering|spay\s+or\s+neuter)\b/i,
    heading: /\b(?:spay\s*(?:\/|&|and)\s*neuter|spaying|neutering)\b/i,
  },
  {
    service: "Emergency",
    phrase: /\b(?:emergency\s+veterinary\s+(?:care|services?)|emergency\s+pet\s+care|24\s*\/\s*7\s+(?:emergency|vet)|24.hour\s+emergency\s+(?:care|services?))\b/i,
    heading: /\b(?:emergency\s+(?:care|services?|veterinary)|24\s*\/\s*7\s+emergency)\b/i,
  },
];

function safeWebsite(raw) {
  try {
    if (typeof raw !== "string") return null;

    const url = new URL(raw);
    const host = url.hostname.toLowerCase();

    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      (url.port && url.port !== "443")
    ) return null;

    if (
      !host.includes(".") ||
      host.includes(":") ||
      /^\d+(?:\.\d+){3}$/.test(host) ||
      /(?:^|\.)(?:localhost|local|internal|test|invalid|example)$/.test(host) ||
      /(?:^|\.)(?:facebook\.com|instagram\.com|google\.com|yelp\.com|linktr\.ee|tiktok\.com)$/.test(host)
    ) return null;

    url.search = "";
    url.hash = "";
    return url;
  } catch {
    return null;
  }
}

async function fetchBounded(url, maxBytes, accept) {
  const response = await fetch(url, {
    headers: {
      "User-Agent": BOT,
      "Accept": accept,
    },
    redirect: "manual",
    signal: AbortSignal.timeout(8000),
  });

  if (!response.ok) {
    return { status: response.status, text: null };
  }

  const length = Number(
    response.headers.get("content-length") ?? 0
  );

  if (length > maxBytes) {
    await response.body?.cancel();
    return { status: 413, text: null };
  }

  const reader = response.body?.getReader();
  if (!reader) {
    return { status: 422, text: null };
  }

  const chunks = [];
  let size = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    size += value.byteLength;

    if (size > maxBytes) {
      await reader.cancel();
      return { status: 413, text: null };
    }

    chunks.push(value);
  }

  const bytes = new Uint8Array(size);
  let offset = 0;

  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return {
    status: response.status,
    contentType:
      response.headers.get("content-type") ?? "",
    text: new TextDecoder().decode(bytes),
  };
}

async function readRobots(home) {
  const robotsUrl = new URL("/robots.txt", home);

  try {
    const response = await fetchBounded(
      robotsUrl,
      MAX_ROBOTS_BYTES,
      "text/plain"
    );

    if (response.status === 404) {
      return {
        status: "allowed",
        parser: robotsParser(robotsUrl.href, ""),
      };
    }

    if (
      response.status !== 200 ||
      response.text === null
    ) {
      return {
        status: "unavailable",
        parser: null,
        reason: `robots.txt HTTP ${response.status}`,
      };
    }

    const parser = robotsParser(
      robotsUrl.href,
      response.text
    );

    return {
      status: parser.isAllowed(home.href, BOT) === true
        ? "allowed"
        : "blocked",
      parser,
    };
  } catch (error) {
    return {
      status: "unavailable",
      parser: null,
      reason: String(error),
    };
  }
}

async function extractPage(html) {
  const links = [];
  const headings = [];
  const text = [];

  const rewriter = new HTMLRewriter()
    .on("a[href]", {
      element(el) {
        if (links.length < 100) {
          links.push(el.getAttribute("href"));
        }
      },
    })
    .on("h1, h2, h3, h4", {
      text(chunk) {
        if (headings.join("").length < 10000) {
          headings.push(chunk.text);
        }
      },
    })
    .on("main p, main li, article p, article li", {
      text(chunk) {
        if (text.join("").length < 35000) {
          text.push(chunk.text);
        }
      },
    });

  await rewriter.transform(
    new Response(html, {
      headers: {
        "content-type": "text/html; charset=utf-8",
      },
    })
  ).text();

  return {
    links: links.filter(Boolean),
    headings: headings.join(" ").replace(/\s+/g, " "),
    body: text.join(" ").replace(/\s+/g, " "),
  };
}

function getEvidence(page, url) {
  const isServicePage =
    /\b(?:services?|vaccinations?|dental|spay|neuter|emergency)\b/i
      .test(url.pathname.replace(/[-_]/g, " "));

  const matches = [];

  for (const rule of RULES) {
    const headingMatch = page.headings.match(rule.heading);
    const bodyMatch = page.body.match(rule.phrase);

    if (
      !headingMatch &&
      !(isServicePage && bodyMatch)
    ) continue;

    const excerpt = (
      headingMatch?.[0] ??
      bodyMatch?.[0] ??
      ""
    ).slice(0, 180);

    // A basic negative-claim safeguard.
    if (
      /\b(?:we do not offer|not available|discontinued|no longer offer)\b.{0,70}\b(?:vaccin|dental|spay|neuter|emergency)/i
        .test(page.body)
    ) continue;

    matches.push({
      service: rule.service,
      source_url: url.href,
      evidence_text: excerpt,
    });
  }

  return matches;
}

function validServiceLink(raw, home) {
  try {
    const link = new URL(raw, home);

    const originalDomain =
      home.hostname.replace(/^www\./, "");

    if (
      link.protocol !== "https:" ||
      link.hostname.replace(/^www\./, "") !==
        originalDomain
    ) return null;

    const normalizedPath =
      link.pathname.replace(/[-_]/g, " ");

    if (
      !/\b(?:services?|vaccin\w*|dental|spay|neuter|emergency)\b/i
        .test(normalizedPath)
    ) return null;

    if (
      /\b(?:blog|news|article|faq|career|shop)\b/i
        .test(normalizedPath)
    ) return null;

    link.search = "";
    link.hash = "";
    return link;
  } catch {
    return null;
  }
}

async function inspectClinic(clinic) {
  const home = safeWebsite(clinic.website);

  if (!home) {
    return { status: "no_website", evidence: [] };
  }

  const robotsResult = await readRobots(home);

  if (robotsResult.status !== "allowed") {
    console.log("Website verification skipped:", {
      clinic: clinic.name,
      website: home.href,
      status: robotsResult.status,
      reason: robotsResult.reason ?? "Crawling disallowed",
    });

    return {
      status: robotsResult.status,
      evidence: [],
    };
  }

  const robots = robotsResult.parser;

  const delay = robots.getCrawlDelay(BOT) ?? 0;

  if (delay > 10) {
    console.log("Clinic deferred due to crawl delay:", {
      clinic: clinic.name,
      website: home.href,
      delay,
    });

    return {
      status: "deferred",
      evidence: [],
    };
  }

  const queue = [home];
  const seen = new Set();
  const evidence = new Map();

  let readablePages = 0;

  while (
    queue.length &&
    seen.size < MAX_PAGES_PER_CLINIC
  ) {
    const pageUrl = queue.shift();

    if (
      seen.has(pageUrl.href) ||
      robots.isAllowed(pageUrl.href, BOT) !== true
    ) continue;

    seen.add(pageUrl.href);

    if (seen.size > 1) {
      await new Promise((resolve) =>
        setTimeout(
          resolve,
          Math.max(1200, delay * 1000)
        )
      );
    }

    let response;

    try {
      response = await fetchBounded(
        pageUrl,
        MAX_HTML_BYTES,
        "text/html"
      );
    } catch (error) {
      console.warn(
        "Vet website fetch failed:",
        clinic.place_id,
        String(error)
      );
      continue;
    }

    if (
      !response.text ||
      !/text\/html/i.test(response.contentType)
    ) {
      console.log("Clinic page unavailable:", {
        clinic: clinic.name,
        url: pageUrl.href,
        httpStatus: response.status,
        contentType: response.contentType,
      });

      continue;
    }

    readablePages++;

    const page = await extractPage(response.text);

    for (const match of getEvidence(page, pageUrl)) {
      if (!evidence.has(match.service)) {
        evidence.set(match.service, match);
      }
    }

    for (const href of page.links) {
      const link = validServiceLink(href, home);

      if (
        link &&
        !seen.has(link.href) &&
        !queue.some((item) =>
          item.href === link.href
        )
      ) {
        queue.push(link);
      }
    }
  }

  return {
    status: readablePages
      ? "checked"
      : "unavailable",
    evidence: [...evidence.values()],
  };
}

export async function processClinicVerification(env) {
  if (!env.VET_DB) {
    throw new Error("VET_DB binding is required");
  }

  const { results: clinics = [] } =
    await env.VET_DB.prepare(`
      SELECT place_id, name, website
      FROM vet_clinics
      WHERE website IS NOT NULL
        AND website != ''
        AND (
          last_checked_at IS NULL
          OR datetime(last_checked_at) <
            datetime('now', '-7 days')
        )
      ORDER BY
        CASE WHEN last_checked_at IS NULL
          THEN 0 ELSE 1 END,
        last_checked_at ASC,
        created_at ASC
      LIMIT ?
    `)
    .bind(MAX_CLINICS_PER_RUN)
    .all();

  let scanned = 0;
  let found = 0;

  for (const clinic of clinics) {
    let result;

    try {
      result = await inspectClinic(clinic);
    } catch (error) {
      console.error(
        "Clinic verification failed:",
        clinic.place_id,
        String(error)
      );

      result = {
        status: "error",
        evidence: [],
      };
    }

    const now = new Date().toISOString();

    const statements = result.evidence.map(
      (item) =>
        env.VET_DB.prepare(`
          INSERT INTO clinic_service_evidence
            (
              place_id,
              service,
              source_url,
              evidence_text,
              detected_at
            )
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(place_id, service)
          DO UPDATE SET
            source_url = excluded.source_url,
            evidence_text = excluded.evidence_text,
            detected_at = excluded.detected_at
        `).bind(
          clinic.place_id,
          item.service,
          item.source_url,
          item.evidence_text,
          now
        )
    );

    statements.push(
      env.VET_DB.prepare(`
        UPDATE vet_clinics
        SET status = ?, last_checked_at = ?
        WHERE place_id = ?
      `).bind(
        result.status,
        now,
        clinic.place_id
      )
    );

    await env.VET_DB.batch(statements);

    scanned++;
    found += result.evidence.length;

    console.log("Vet verification:", {
      placeId: clinic.place_id,
      status: result.status,
      evidenceCount: result.evidence.length,
    });
  }

  console.log(
    "Vet verification batch completed:",
    { scanned, found }
  );

  return { scanned, found };
}

// Automatically store newly discovered clinics.
// This function does not verify their services.
export async function upsertDiscoveredVetClinics(
  clinics,
  env
) {
  if (!env.VET_DB || clinics.length === 0) return;

  const statements = clinics
    .filter((clinic) => clinic.id && clinic.name)
    .map((clinic) =>
      env.VET_DB.prepare(`
        INSERT INTO vet_clinics
          (place_id, name, address, website)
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
        clinic.address ?? null,
        clinic.website ?? null
      )
    );

  if (statements.length > 0) {
    await env.VET_DB.batch(statements);
  }
}
