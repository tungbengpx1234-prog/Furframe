import { heuristicFlags, parseWrite, WRITE_LIMIT, WRITE_WINDOW_MS, type CleanWrite, type WriteBody } from "../shared/ledger";
import { allowsWrite } from "../shared/origin";
import { verifyTurnstile } from "../shared/turnstile";
import { demoWaitingPets } from "../shared/fundraising";

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  TURNSTILE_SECRET?: string;
  TURNSTILE_SITE_KEY?: string;
}

let migrated: Promise<void> | null = null;

async function migrate(env: Env): Promise<void> {
  if (!migrated) {
    migrated = (async () => {
      await env.DB.batch([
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
          photo_jpeg TEXT,
          waiting_pet_id TEXT,
          idempotency_key TEXT,
          requested_amount_cents INTEGER
        )`),
        env.DB.prepare(`CREATE INDEX IF NOT EXISTS ledger_flagged ON ledger (flagged, kind)`),
        env.DB.prepare(`CREATE TABLE IF NOT EXISTS rate_hits (
          ip_hash TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          write_id TEXT
        )`),
        env.DB.prepare(`CREATE INDEX IF NOT EXISTS rate_ip ON rate_hits (ip_hash, created_at)`),
        env.DB.prepare(`CREATE TABLE IF NOT EXISTS form_tokens (
          id TEXT PRIMARY KEY,
          issued_at INTEGER NOT NULL,
          ip_hash TEXT NOT NULL,
          used INTEGER NOT NULL DEFAULT 0,
          claim_id TEXT
        )`),
        env.DB.prepare(`CREATE TABLE IF NOT EXISTS write_guard (
          k INTEGER PRIMARY KEY,
          v INTEGER NOT NULL CHECK (v = 1)
        )`),
        env.DB.prepare(`CREATE TABLE IF NOT EXISTS waiting_pets (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          species INTEGER NOT NULL,
          age_months INTEGER NOT NULL,
          rescue_id TEXT NOT NULL,
          rescue_name TEXT NOT NULL,
          photo_url TEXT NOT NULL,
          daily_cost_cents INTEGER NOT NULL,
          goal_cents INTEGER NOT NULL,
          p_wait_100 REAL NOT NULL,
          is_demo INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL
        )`),
      ]);
      // Ensure waiting_pet_id column exists on pre-002 databases
      try {
        await env.DB.prepare(`ALTER TABLE ledger ADD COLUMN waiting_pet_id TEXT`).run();
      } catch {
        // Column already exists
      }
      try {
        await env.DB.prepare(`ALTER TABLE ledger ADD COLUMN idempotency_key TEXT`).run();
      } catch {
        // Column already exists
      }
      // Original normalized requested amount, kept apart from the recorded (possibly goal-capped) amount.
      // Rows written before this column stay NULL and fall back to the recorded amount when matching.
      try {
        await env.DB.prepare(`ALTER TABLE ledger ADD COLUMN requested_amount_cents INTEGER`).run();
      } catch {
        // Column already exists
      }
      await env.DB.prepare(
        `CREATE UNIQUE INDEX IF NOT EXISTS ledger_idempotency_key
         ON ledger (idempotency_key)
         WHERE idempotency_key IS NOT NULL AND idempotency_key != ''`,
      ).run();
      try {
        await env.DB.prepare(`ALTER TABLE form_tokens ADD COLUMN claim_id TEXT`).run();
      } catch {
        // Column already exists
      }
      try {
        await env.DB.prepare(`ALTER TABLE rate_hits ADD COLUMN write_id TEXT`).run();
      } catch {
        // Column already exists
      }
      await env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS write_guard (
          k INTEGER PRIMARY KEY,
          v INTEGER NOT NULL CHECK (v = 1)
        )`,
      ).run();
      await env.DB.prepare(`CREATE INDEX IF NOT EXISTS ledger_waiting_pet ON ledger (waiting_pet_id, flagged, kind)`).run();
      const seedStmts = demoWaitingPets().map((p) =>
        env.DB.prepare(
          `INSERT INTO waiting_pets (
            id, name, species, age_months, rescue_id, rescue_name, photo_url,
            daily_cost_cents, goal_cents, p_wait_100, is_demo, created_at
          ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 1, '2026-12-26T00:00:00.000Z')
          ON CONFLICT (id) DO NOTHING`,
        ).bind(p.id, p.name, p.species, p.ageMonths, p.rescueId, p.rescueName, p.photoUrl, p.dailyCostCents, p.goalCents, p.pWait100),
      );
      await env.DB.batch(seedStmts);
      await env.DB.prepare(`UPDATE waiting_pets SET daily_cost_cents = 50, goal_cents = 1500 WHERE is_demo = 1`).run();
      await env.DB.batch(
        demoWaitingPets().map((p) =>
          env.DB.prepare(`UPDATE waiting_pets SET photo_url = ?1, p_wait_100 = ?2 WHERE id = ?3 AND is_demo = 1`).bind(p.photoUrl, p.pWait100, p.id),
        ),
      );
    })();
  }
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
  return allowsWrite(request.headers);
}

type WaitingPetDbRow = {
  id: string;
  name: string;
  species: number;
  age_months: number;
  rescue_id: string;
  rescue_name: string;
  photo_url: string;
  daily_cost_cents: number;
  goal_cents: number;
  p_wait_100: number;
  is_demo: number;
};

async function waitingPets(env: Env): Promise<Response> {
  const pets = await env.DB.prepare(
    `SELECT id, name, species, age_months, rescue_id, rescue_name, photo_url,
            daily_cost_cents, goal_cents, p_wait_100, is_demo
     FROM waiting_pets ORDER BY p_wait_100 DESC, id ASC`,
  ).all<WaitingPetDbRow>();
  const funded = await env.DB.prepare(
    `SELECT waiting_pet_id, COALESCE(SUM(amount_cents), 0) AS funded_cents
     FROM ledger
     WHERE flagged = 0 AND kind = 'donation' AND waiting_pet_id IS NOT NULL
     GROUP BY waiting_pet_id`,
  ).all<{ waiting_pet_id: string; funded_cents: number }>();
  const fundedMap = new Map<string, number>();
  for (const row of funded.results ?? []) fundedMap.set(row.waiting_pet_id, row.funded_cents ?? 0);
  return json({
    simulated: true,
    pets: (pets.results ?? []).map((p) => {
      const goalCents = p.goal_cents || p.daily_cost_cents * 30;
      const fundedCents = fundedMap.get(p.id) ?? 0;
      return {
        id: p.id,
        name: p.name,
        species: p.species === 2 ? 2 : 1,
        ageMonths: p.age_months,
        rescueId: p.rescue_id,
        rescueName: p.rescue_name,
        photoUrl: p.photo_url,
        dailyCostCents: p.daily_cost_cents,
        goalCents,
        fundedCents,
        remainingCents: Math.max(0, goalCents - fundedCents),
        pWait100: p.p_wait_100,
        isDemo: p.is_demo !== 0,
      };
    }),
  });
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
    if (url.pathname === "/api/waiting-pets" && request.method === "GET") return waitingPets(env);

    const cardMatch = url.pathname.match(/^\/api\/cards\/([A-Za-z0-9-]{8,80})$/);
    if (cardMatch && request.method === "GET") {
      const row = await env.DB.prepare(
        `SELECT id, pet_name, story, appeal, p30, wait_band, photo_jpeg, rescue_name, waiting_pet_id, created_at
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
          waiting_pet_id: string | null;
          created_at: string;
        }>();
      if (!row) return json({ error: "That card was not found." }, 404);
      let waitingPet: Record<string, unknown> | null = null;
      if (row.waiting_pet_id) {
        const pet = await env.DB.prepare(
          `SELECT id, name, species, age_months, rescue_id, rescue_name, photo_url, daily_cost_cents, goal_cents, p_wait_100
           FROM waiting_pets WHERE id = ?1`,
        )
          .bind(row.waiting_pet_id)
          .first<{
            id: string;
            name: string;
            species: number;
            age_months: number;
            rescue_id: string;
            rescue_name: string;
            photo_url: string;
            daily_cost_cents: number;
            goal_cents: number;
            p_wait_100: number;
          }>();
        if (pet) {
          const funded = await env.DB.prepare(
            `SELECT COALESCE(SUM(amount_cents), 0) AS funded_cents
             FROM ledger WHERE flagged = 0 AND kind = 'donation' AND waiting_pet_id = ?1`,
          )
            .bind(pet.id)
            .first<{ funded_cents: number }>();
          const goalCents = pet.goal_cents || pet.daily_cost_cents * 30;
          const fundedCents = funded?.funded_cents ?? 0;
          waitingPet = {
            id: pet.id,
            name: pet.name,
            species: pet.species,
            age_months: pet.age_months,
            rescue_id: pet.rescue_id,
            rescue_name: pet.rescue_name,
            photo_url: pet.photo_url,
            daily_cost_cents: pet.daily_cost_cents,
            goal_cents: goalCents,
            funded_cents: fundedCents,
            remaining_cents: Math.max(0, goalCents - fundedCents),
            p_wait_100: pet.p_wait_100,
          };
        }
      }
      return json({ ...row, waiting_pet: waitingPet, simulated: true });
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
    const idempotencyKey = url.pathname === "/api/checkout" ? readIdempotencyKey(body) : null;
    if (idempotencyKey === false) return json({ error: "The idempotency key is not valid." }, 400);
    const parsed = parseWrite(body);
    if (!parsed.ok) return json({ error: parsed.error }, 400);

    if (!env.TURNSTILE_SECRET) {
      return json({ error: "Simulated writes are paused until Turnstile is configured." }, 503);
    }
    const ip = clientIp(request);
    const ipHash = await hashIp(ip);
    const existing = idempotencyKey ? await findWorkerCheckoutByKey(env, idempotencyKey) : null;
    if (existing && (await workerCheckoutMatches(env, existing, parsed.value, ipHash))) {
      return workerReplayResponse(env, existing);
    }

    const human = await verifyTurnstile(env.TURNSTILE_SECRET, parsed.value.turnstileToken, ip);
    if (!human) return json({ error: "The bot check failed. Refresh the form and try again." }, 400);

    if (existing) {
      return json({ error: "That idempotency key was already used for a different gift." }, 409);
    }
    const now = Date.now();
    const since = now - WRITE_WINDOW_MS;
    const hits = await env.DB.prepare(`SELECT COUNT(*) AS n FROM rate_hits WHERE ip_hash = ?1 AND created_at > ?2`)
      .bind(ipHash, since)
      .first<{ n: number }>();
    if ((hits?.n ?? 0) >= WRITE_LIMIT) {
      return json({ error: "Too many saves from this network. Wait a few minutes." }, 429);
    }

    const tokenRow = await env.DB.prepare(`SELECT issued_at, used, ip_hash FROM form_tokens WHERE id = ?1`)
      .bind(parsed.value.formToken)
      .first<{ issued_at: number; used: number; ip_hash: string }>();
    if (!tokenRow || tokenRow.used !== 0 || tokenRow.ip_hash !== ipHash) {
      return json({ error: "Open the form again, then submit." }, 400);
    }

    let rescueId = parsed.value.rescueId;
    let rescueName = parsed.value.rescueName;
    let effectiveAmountCents = parsed.value.amountCents;
    let waitingPetId = parsed.value.waitingPetId;
    let goalCents: number | null = null;
    let fundedBefore = 0;

    if (waitingPetId) {
      const pet = await env.DB.prepare(
        `SELECT id, name, rescue_id, rescue_name, daily_cost_cents, goal_cents
         FROM waiting_pets WHERE id = ?1`,
      )
        .bind(waitingPetId)
        .first<{ id: string; name: string; rescue_id: string; rescue_name: string; daily_cost_cents: number; goal_cents: number }>();
      if (!pet) {
        if (parsed.value.kind === "donation") {
          return json({ error: "That waiting pet was not found." }, 404);
        }
        waitingPetId = null;
      } else {
        rescueId = pet.rescue_id as typeof rescueId;
        rescueName = pet.rescue_name;
        goalCents = pet.goal_cents || pet.daily_cost_cents * 30;
        const funded = await env.DB.prepare(
          `SELECT COALESCE(SUM(amount_cents), 0) AS funded_cents
           FROM ledger WHERE flagged = 0 AND kind = 'donation' AND waiting_pet_id = ?1`,
        )
          .bind(pet.id)
          .first<{ funded_cents: number }>();
        fundedBefore = funded?.funded_cents ?? 0;
        if (parsed.value.kind === "donation") {
          const remaining = Math.max(0, goalCents - fundedBefore);
          if (remaining <= 0) {
            const replay = await replayCommittedCheckout(env, idempotencyKey, parsed.value, ipHash);
            if (replay) return replay;
            return json(
              {
                ok: false,
                error: "This pet's 30-day care goal is already funded. Choose another waiting pet.",
                goalCents,
                fundedCents: fundedBefore,
                remainingCents: 0,
              },
              409,
            );
          }
          effectiveAmountCents = Math.min(parsed.value.amountCents ?? 0, remaining);
        }
      }
    }

    // Duplicate hold is decided inside the write batch so a matching row cannot
    // slip in between this check and the ledger insert.
    const flags = heuristicFlags({
      honeypot: parsed.value.honeypot,
      issuedAt: tokenRow.issued_at,
      now,
      duplicate: false,
    });

    const id = crypto.randomUUID();
    const writeId = crypto.randomUUID();
    const flagged = flags.flagged ? 1 : 0;
    try {
      await env.DB.batch([
        env.DB.prepare(`UPDATE form_tokens SET used = 1, claim_id = ?1 WHERE id = ?2 AND used = 0 AND ip_hash = ?3`).bind(
          writeId,
          parsed.value.formToken,
          ipHash,
        ),
        env.DB.prepare(
          `INSERT INTO write_guard (k, v)
           SELECT 1, 0
           WHERE NOT EXISTS (
             SELECT 1 FROM form_tokens WHERE id = ?1 AND used = 1 AND claim_id = ?2 AND ip_hash = ?3
           )`,
        ).bind(parsed.value.formToken, writeId, ipHash),
        env.DB.prepare(
          `INSERT INTO rate_hits (ip_hash, created_at, write_id)
           SELECT ?1, ?2, ?3
           WHERE EXISTS (SELECT 1 FROM form_tokens WHERE id = ?4 AND claim_id = ?3)
             AND (SELECT COUNT(*) FROM rate_hits WHERE ip_hash = ?1 AND created_at > ?5) < ?6`,
        ).bind(ipHash, now, writeId, parsed.value.formToken, since, WRITE_LIMIT),
        env.DB.prepare(
          `INSERT INTO write_guard (k, v)
           SELECT 1, 0
           WHERE NOT EXISTS (SELECT 1 FROM rate_hits WHERE write_id = ?1)`,
        ).bind(writeId),
        env.DB.prepare(
          `INSERT INTO ledger (
            id, kind, created_at, ip_hash, amount_cents, cadence, rescue_id, rescue_name,
            pet_name, display_name, story, flagged, flag_reasons, appeal, p30, wait_band, photo_jpeg, waiting_pet_id,
            idempotency_key, requested_amount_cents
          )
          SELECT
            ?1, ?2, ?3, ?4,
            amt.amount_cents,
            ?6, ?7, ?8, ?9, ?10, ?11,
            CASE
              WHEN ?12 = 1 OR EXISTS (
                SELECT 1 FROM ledger
                WHERE ip_hash = ?4 AND kind = ?2 AND pet_name = ?9
                  AND IFNULL(waiting_pet_id, '') = IFNULL(?18, '')
                  AND IFNULL(amount_cents, -1) = IFNULL(amt.amount_cents, -1)
                  AND created_at > ?21
              ) THEN 1
              ELSE 0
            END,
            CASE
              WHEN EXISTS (
                SELECT 1 FROM ledger
                WHERE ip_hash = ?4 AND kind = ?2 AND pet_name = ?9
                  AND IFNULL(waiting_pet_id, '') = IFNULL(?18, '')
                  AND IFNULL(amount_cents, -1) = IFNULL(amt.amount_cents, -1)
                  AND created_at > ?21
              ) THEN CASE WHEN IFNULL(?13, '') = '' THEN 'duplicate' ELSE ?13 || ',duplicate' END
              ELSE ?13
            END,
            ?14, ?15, ?16, ?17, ?18, ?22, ?23
          FROM (
            SELECT CASE
              WHEN ?2 = 'donation' AND ?18 IS NOT NULL THEN
                MIN(
                  ?5,
                  MAX(
                    0,
                    (SELECT CASE WHEN goal_cents > 0 THEN goal_cents ELSE daily_cost_cents * 30 END FROM waiting_pets WHERE id = ?18)
                    - COALESCE((SELECT SUM(amount_cents) FROM ledger WHERE flagged = 0 AND kind = 'donation' AND waiting_pet_id = ?18), 0)
                  )
                )
              ELSE ?5
            END AS amount_cents
          ) AS amt
          WHERE EXISTS (SELECT 1 FROM form_tokens WHERE id = ?19 AND claim_id = ?20)
            AND EXISTS (SELECT 1 FROM rate_hits WHERE write_id = ?20)
            AND (
              ?2 != 'donation'
              OR ?18 IS NULL
              OR (
                (SELECT CASE WHEN goal_cents > 0 THEN goal_cents ELSE daily_cost_cents * 30 END FROM waiting_pets WHERE id = ?18)
                - COALESCE((SELECT SUM(amount_cents) FROM ledger WHERE flagged = 0 AND kind = 'donation' AND waiting_pet_id = ?18), 0)
              ) > 0
            )`,
        ).bind(
          id,
          parsed.value.kind,
          new Date(now).toISOString(),
          ipHash,
          effectiveAmountCents,
          parsed.value.cadence,
          rescueId,
          rescueName,
          parsed.value.petName,
          parsed.value.displayName,
          parsed.value.story,
          flagged,
          flags.reasons.join(","),
          parsed.value.appeal,
          parsed.value.p30,
          parsed.value.waitBand,
          parsed.value.photoJpeg,
          waitingPetId,
          parsed.value.formToken,
          writeId,
          new Date(since).toISOString(),
          idempotencyKey,
          parsed.value.amountCents,
        ),
        env.DB.prepare(
          `INSERT INTO write_guard (k, v)
           SELECT 1, 0
           WHERE NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?1)`,
        ).bind(id),
        env.DB.prepare(`DELETE FROM rate_hits WHERE created_at < ?1`).bind(now - 60 * 60 * 1000),
      ]);
    } catch {
      if (idempotencyKey) {
        const previous = await findWorkerCheckoutByKey(env, idempotencyKey);
        if (previous) {
          if (await workerCheckoutMatches(env, previous, parsed.value, ipHash)) {
            return workerReplayResponse(env, previous);
          }
          return json({ error: "That idempotency key was already used for a different gift." }, 409);
        }
      }
      const tokenAfter = await env.DB.prepare(`SELECT used, ip_hash FROM form_tokens WHERE id = ?1`)
        .bind(parsed.value.formToken)
        .first<{ used: number; ip_hash: string }>();
      if (!tokenAfter || tokenAfter.used !== 0 || tokenAfter.ip_hash !== ipHash) {
        return json({ error: "Open the form again, then submit." }, 400);
      }
      const hitsAfter = await env.DB.prepare(`SELECT COUNT(*) AS n FROM rate_hits WHERE ip_hash = ?1 AND created_at > ?2`)
        .bind(ipHash, since)
        .first<{ n: number }>();
      if ((hitsAfter?.n ?? 0) >= WRITE_LIMIT) {
        return json({ error: "Too many saves from this network. Wait a few minutes." }, 429);
      }
      if (parsed.value.kind === "donation" && waitingPetId && goalCents !== null) {
        const fundedNow = await env.DB.prepare(
          `SELECT COALESCE(SUM(amount_cents), 0) AS funded_cents
           FROM ledger WHERE flagged = 0 AND kind = 'donation' AND waiting_pet_id = ?1`,
        )
          .bind(waitingPetId)
          .first<{ funded_cents: number }>();
        const fundedCents = fundedNow?.funded_cents ?? 0;
        if (goalCents - fundedCents <= 0) {
          const replay = await replayCommittedCheckout(env, idempotencyKey, parsed.value, ipHash);
          if (replay) return replay;
          return json(
            {
              ok: false,
              error: "This pet's 30-day care goal is already funded. Choose another waiting pet.",
              goalCents,
              fundedCents,
              remainingCents: 0,
            },
            409,
          );
        }
      }
      return json({ error: "Could not save that simulated record." }, 500);
    }

    const saved = await env.DB.prepare(`SELECT amount_cents, flagged, flag_reasons FROM ledger WHERE id = ?1`)
      .bind(id)
      .first<{ amount_cents: number | null; flagged: number; flag_reasons: string | null }>();
    effectiveAmountCents = saved?.amount_cents ?? effectiveAmountCents;
    const held = (saved?.flagged ?? flagged) === 1;
    const reasons = (saved?.flag_reasons ?? flags.reasons.join(","))
      .split(",")
      .map((reason) => reason.trim())
      .filter(Boolean);
    const fundedRow =
      waitingPetId && goalCents !== null
        ? await env.DB.prepare(
            `SELECT COALESCE(SUM(amount_cents), 0) AS funded_cents
             FROM ledger WHERE flagged = 0 AND kind = 'donation' AND waiting_pet_id = ?1`,
          )
            .bind(waitingPetId)
            .first<{ funded_cents: number }>()
        : null;
    const fundedAfter = fundedRow?.funded_cents ?? fundedBefore;

    return json({
      ok: true,
      id,
      simulated: true,
      held,
      reasons,
      rescueName,
      path: parsed.value.kind === "card" ? `/c/${id}` : null,
      waitingPetId,
      amountCents: effectiveAmountCents,
      goalCents,
      fundedCents: goalCents !== null ? fundedAfter : null,
      remainingCents: goalCents !== null ? Math.max(0, goalCents - fundedAfter) : null,
    });
  },
};

const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,80}$/;

function readIdempotencyKey(body: WriteBody): string | null | false {
  const raw = (body as { idempotencyKey?: unknown }).idempotencyKey;
  if (raw === undefined || raw === null || raw === "") return null;
  return typeof raw === "string" && IDEMPOTENCY_KEY.test(raw) ? raw : false;
}

type WorkerCheckoutRow = {
  id: string;
  kind: string;
  ip_hash: string;
  amount_cents: number | null;
  cadence: string | null;
  rescue_id: string | null;
  rescue_name: string;
  pet_name: string | null;
  display_name: string | null;
  flagged: number;
  flag_reasons: string | null;
  waiting_pet_id: string | null;
  requested_amount_cents: number | null;
};

async function findWorkerCheckoutByKey(env: Env, key: string): Promise<WorkerCheckoutRow | null> {
  return env.DB.prepare(
    `SELECT id, kind, ip_hash, amount_cents, cadence, rescue_id, rescue_name,
            pet_name, display_name, flagged, flag_reasons, waiting_pet_id, requested_amount_cents
     FROM ledger WHERE idempotency_key = ?1`,
  )
    .bind(key)
    .first<WorkerCheckoutRow>();
}

async function workerCheckoutMatches(
  env: Env,
  row: WorkerCheckoutRow,
  incoming: CleanWrite,
  ipHash: string,
): Promise<boolean> {
  if (
    row.kind !== incoming.kind ||
    row.ip_hash !== ipHash ||
    // Compare against the original requested amount when it was stored; the recorded
    // amount_cents may be lower because the server capped the gift to the remaining goal.
    // Legacy rows (NULL) keep the previous comparison against the recorded amount.
    (row.requested_amount_cents ?? row.amount_cents) !== incoming.amountCents ||
    (row.cadence ?? null) !== (incoming.cadence ?? null) ||
    (row.pet_name ?? "") !== incoming.petName ||
    (row.display_name ?? "") !== incoming.displayName ||
    (row.waiting_pet_id ?? null) !== (incoming.waitingPetId ?? null)
  ) {
    return false;
  }
  let expectedRescueId: string = incoming.rescueId;
  if (incoming.waitingPetId) {
    const pet = await env.DB.prepare(`SELECT rescue_id FROM waiting_pets WHERE id = ?1`)
      .bind(incoming.waitingPetId)
      .first<{ rescue_id: string }>();
    if (pet) expectedRescueId = pet.rescue_id;
  }
  return (row.rescue_id ?? null) === expectedRescueId;
}

// The bot check has already passed on these paths, so a committed row with the same key
// answers like the post-insert duplicate path: replay when the original request matches, 409 otherwise.
async function replayCommittedCheckout(
  env: Env,
  idempotencyKey: string | null,
  incoming: CleanWrite,
  ipHash: string,
): Promise<Response | null> {
  if (!idempotencyKey) return null;
  const previous = await findWorkerCheckoutByKey(env, idempotencyKey);
  if (!previous) return null;
  if (await workerCheckoutMatches(env, previous, incoming, ipHash)) {
    return workerReplayResponse(env, previous);
  }
  return json({ error: "That idempotency key was already used for a different gift." }, 409);
}

async function workerReplayResponse(env: Env, row: WorkerCheckoutRow): Promise<Response> {
  let goalCents: number | null = null;
  let fundedCents: number | null = null;
  let remainingCents: number | null = null;
  if (row.waiting_pet_id) {
    const pet = await env.DB.prepare(`SELECT daily_cost_cents, goal_cents FROM waiting_pets WHERE id = ?1`)
      .bind(row.waiting_pet_id)
      .first<{ daily_cost_cents: number; goal_cents: number }>();
    if (pet) {
      goalCents = pet.goal_cents || pet.daily_cost_cents * 30;
      const funded = await env.DB.prepare(
        `SELECT COALESCE(SUM(amount_cents), 0) AS funded_cents
         FROM ledger WHERE flagged = 0 AND kind = 'donation' AND waiting_pet_id = ?1`,
      )
        .bind(row.waiting_pet_id)
        .first<{ funded_cents: number }>();
      fundedCents = funded?.funded_cents ?? 0;
      remainingCents = Math.max(0, goalCents - fundedCents);
    }
  }
  const reasons = (row.flag_reasons ?? "")
    .split(",")
    .map((reason) => reason.trim())
    .filter(Boolean);
  return json({
    ok: true,
    id: row.id,
    simulated: true,
    held: row.flagged === 1,
    reasons,
    rescueName: row.rescue_name,
    path: row.kind === "card" ? `/c/${row.id}` : null,
    waitingPetId: row.waiting_pet_id,
    amountCents: row.amount_cents,
    goalCents,
    fundedCents,
    remainingCents,
    replayed: true,
  });
}
