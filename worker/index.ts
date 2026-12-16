import { heuristicFlags, parseWrite, WRITE_LIMIT, WRITE_WINDOW_MS, type WriteBody } from "../shared/ledger";
import { verifyTurnstile } from "../shared/turnstile";

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  TURNSTILE_SECRET?: string;
  TURNSTILE_SITE_KEY?: string;
}

let migrated: Promise<void> | null = null;

function migrate(env: Env): Promise<void> {
  migrated ??= env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS ledger (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      created_at TEXT NOT NULL,
      ip_hash TEXT NOT NULL,
      amount_cents INTEGER,
      cadence TEXT,
      rescue_id TEXT,
      rescue_name TEXT,
      pet_name TEXT,
      display_name TEXT,
      story TEXT,
      flagged INTEGER NOT NULL DEFAULT 0,
      flag_reasons TEXT,
      appeal REAL,
      p30 REAL,
      wait_band TEXT,
      photo_jpeg TEXT
    )`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS ledger_flagged ON ledger (flagged, kind)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS rate_hits (
      ip_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS rate_ip ON rate_hits (ip_hash, created_at)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS form_tokens (
      id TEXT PRIMARY KEY,
      issued_at INTEGER NOT NULL,
      ip_hash TEXT NOT NULL,
      used INTEGER NOT NULL DEFAULT 0
    )`),
  ]).then(() => undefined);
  return migrated;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function clientIp(request: Request): string {
  return request.headers.get("CF-Connecting-IP") || request.headers.get("x-forwarded-for") || "0.0.0.0";
}

async function hashIp(ip: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`furframe-v1|${ip}`));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

function sameOrigin(request: Request): boolean {
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") return false;
  const origin = request.headers.get("origin");
  if (!origin) return fetchSite === "same-origin" || fetchSite === "none" || request.method === "GET";
  try {
    return new URL(origin).host === new URL(request.url).host;
  } catch {
    return false;
  }
}

async function impact(env: Env): Promise<Response> {
  const grouped = await env.DB.prepare(
    `SELECT rescue_name, kind, COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS cents
     FROM ledger WHERE flagged = 0 GROUP BY rescue_name, kind`,
  ).all<{ rescue_name: string; kind: string; n: number; cents: number }>();
  const flagged = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ledger WHERE flagged = 1`).first<{ n: number }>();
  const rescues = new Map<string, { rescue: string; monthlyCents: number; pledgeCount: number; donationCents: number; donationCount: number; cards: number }>();
  for (const row of grouped.results ?? []) {
    const bucket = rescues.get(row.rescue_name) ?? {
      rescue: row.rescue_name,
      monthlyCents: 0,
      pledgeCount: 0,
      donationCents: 0,
      donationCount: 0,
      cards: 0,
    };
    if (row.kind === "pledge") {
      bucket.monthlyCents += row.cents;
      bucket.pledgeCount += row.n;
    } else if (row.kind === "donation") {
      bucket.donationCents += row.cents;
      bucket.donationCount += row.n;
    } else if (row.kind === "card") {
      bucket.cards += row.n;
    }
    rescues.set(row.rescue_name, bucket);
  }
  let monthlyCents = 0;
  let pledgeCount = 0;
  let donationCents = 0;
  let donationCount = 0;
  let cards = 0;
  for (const row of rescues.values()) {
    monthlyCents += row.monthlyCents;
    pledgeCount += row.pledgeCount;
    donationCents += row.donationCents;
    donationCount += row.donationCount;
    cards += row.cards;
  }
  return json({
    simulated: true,
    monthlyCents,
    pledgeCount,
    donationCents,
    donationCount,
    cards,
    flagged: flagged?.n ?? 0,
    rescues: [...rescues.values()],
    generatedAt: new Date().toISOString(),
  });
}

function withIsolation(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cross-Origin-Embedder-Policy", "credentialless");
  headers.set("Origin-Agent-Cluster", "?1");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) {
      if (!env.ASSETS) return new Response("Assets are not bound.", { status: 500 });
      let asset = await env.ASSETS.fetch(request);
      if (asset.status === 404 && request.method === "GET" && !url.pathname.includes(".")) {
        asset = await env.ASSETS.fetch(new Request(new URL("/", url.origin), request));
      }
      return withIsolation(asset);
    }
    if (!env.DB) return json({ error: "Database is not configured." }, 500);
    try {
      await migrate(env);
    } catch (error) {
      return json({ error: "Database setup failed.", detail: error instanceof Error ? error.message : "" }, 500);
    }

    if (url.pathname === "/api/health") {
      return json({ ok: true, service: "furframe", turnstile: Boolean(env.TURNSTILE_SECRET), simulated: true });
    }
    if (url.pathname === "/api/config") {
      const siteKey = env.TURNSTILE_SITE_KEY || "";
      return json({
        turnstileSiteKey: siteKey,
        testWidget: false,
        simulated: true,
      });
    }
    if (url.pathname === "/api/impact" && request.method === "GET") return impact(env);

    const cardMatch = url.pathname.match(/^\/api\/cards\/([A-Za-z0-9-]{8,80})$/);
    if (cardMatch && request.method === "GET") {
      const row = await env.DB.prepare(
        `SELECT id, pet_name, story, appeal, p30, wait_band, photo_jpeg, rescue_name, created_at
         FROM ledger WHERE id = ?1 AND kind = 'card'`,
      )
        .bind(cardMatch[1])
        .first<{
          id: string;
          pet_name: string;
          story: string;
          appeal: number | null;
          p30: number | null;
          wait_band: string;
          photo_jpeg: string;
          rescue_name: string;
          created_at: string;
        }>();
      if (!row) return json({ error: "That card was not found." }, 404);
      return json({ ...row, simulated: true });
    }

    if (request.method === "GET" && url.pathname === "/api/form-token") {
      if (!sameOrigin(request)) return json({ error: "Cross-site request blocked." }, 403);
      const ipHash = await hashIp(clientIp(request));
      const id = crypto.randomUUID();
      const issuedAt = Date.now();
      await env.DB.prepare(`INSERT INTO form_tokens (id, issued_at, ip_hash, used) VALUES (?1, ?2, ?3, 0)`)
        .bind(id, issuedAt, ipHash)
        .run();
      return json({ id, issuedAt });
    }

    if (request.method !== "POST" || (url.pathname !== "/api/pledge" && url.pathname !== "/api/checkout" && url.pathname !== "/api/cards")) {
      return json({ error: "Not found." }, 404);
    }
    if (!sameOrigin(request)) return json({ error: "Cross-site request blocked." }, 403);

    const secret = env.TURNSTILE_SECRET || "";
    if (!secret) return json({ error: "Bot check is not configured on this server yet." }, 503);

    const raw = await request.text();
    if (raw.length > 700_000) return json({ error: "That upload is too large." }, 413);
    let body: WriteBody;
    try {
      body = JSON.parse(raw) as WriteBody;
    } catch {
      return json({ error: "Send JSON." }, 400);
    }
    if (url.pathname === "/api/pledge") body.kind = "pledge";
    if (url.pathname === "/api/checkout") body.kind = "donation";
    if (url.pathname === "/api/cards") body.kind = "card";

    const parsed = parseWrite(body);
    if (!parsed.ok) return json({ error: parsed.error }, 400);

    const ip = clientIp(request);
    const ipHash = await hashIp(ip);
    const now = Date.now();
    const since = now - WRITE_WINDOW_MS;
    const hits = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM rate_hits WHERE ip_hash = ?1 AND created_at > ?2`,
    )
      .bind(ipHash, since)
      .first<{ n: number }>();
    if ((hits?.n ?? 0) >= WRITE_LIMIT) {
      return json({ error: "Too many saves from this network. Wait a few minutes." }, 429);
    }

    const tokenRow = await env.DB.prepare(`SELECT issued_at, used, ip_hash FROM form_tokens WHERE id = ?1`)
      .bind(parsed.value.formToken)
      .first<{ issued_at: number; used: number; ip_hash: string }>();
    if (!tokenRow || tokenRow.used || tokenRow.ip_hash !== ipHash) {
      return json({ error: "Open the form again, then submit." }, 400);
    }

    const human = await verifyTurnstile(secret, parsed.value.turnstileToken, ip);
    if (!human) return json({ error: "The bot check failed. Refresh the form and try again." }, 400);

    const duplicate = await env.DB.prepare(
      `SELECT id FROM ledger
       WHERE ip_hash = ?1 AND kind = ?2 AND pet_name = ?3 AND IFNULL(amount_cents, -1) = ?4
         AND created_at > ?5 LIMIT 1`,
    )
      .bind(ipHash, parsed.value.kind, parsed.value.petName, parsed.value.amountCents ?? -1, new Date(since).toISOString())
      .first<{ id: string }>();

    const flags = heuristicFlags({
      honeypot: parsed.value.honeypot,
      issuedAt: tokenRow.issued_at,
      now,
      duplicate: Boolean(duplicate),
    });

    const id = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO ledger (
          id, kind, created_at, ip_hash, amount_cents, cadence, rescue_id, rescue_name,
          pet_name, display_name, story, flagged, flag_reasons, appeal, p30, wait_band, photo_jpeg
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)`,
      ).bind(
        id,
        parsed.value.kind,
        new Date(now).toISOString(),
        ipHash,
        parsed.value.amountCents,
        parsed.value.cadence,
        parsed.value.rescueId,
        parsed.value.rescueName,
        parsed.value.petName,
        parsed.value.displayName,
        parsed.value.story,
        flags.flagged ? 1 : 0,
        flags.reasons.join(","),
        parsed.value.appeal,
        parsed.value.p30,
        parsed.value.waitBand,
        parsed.value.photoJpeg,
      ),
      env.DB.prepare(`UPDATE form_tokens SET used = 1 WHERE id = ?1`).bind(parsed.value.formToken),
      env.DB.prepare(`INSERT INTO rate_hits (ip_hash, created_at) VALUES (?1, ?2)`).bind(ipHash, now),
      env.DB.prepare(`DELETE FROM rate_hits WHERE created_at < ?1`).bind(now - 60 * 60 * 1000),
    ]);

    return json({
      ok: true,
      id,
      simulated: true,
      held: flags.flagged,
      reasons: flags.reasons,
      rescueName: parsed.value.rescueName,
      path: parsed.value.kind === "card" ? `/c/${id}` : null,
    });
  },
};
