import { heuristicFlags, parseWrite, WRITE_LIMIT, WRITE_WINDOW_MS, type WriteBody } from "../shared/ledger.ts";
import { allowsWrite } from "../shared/origin.ts";
import { LOCAL_BOT_TOKEN } from "../shared/bot.ts";
import { verifyTurnstile } from "../shared/turnstile.ts";
import { withDb, type Query } from "./db.ts";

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
  const direct = request.headers.get("cf-connecting-ip") || request.headers.get("x-real-ip");
  if (direct) return direct.trim();
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0]?.trim() || "0.0.0.0";
  return "0.0.0.0";
}

async function hashIp(ip: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`furframe-v1|${ip}`));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

function num(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim() !== "") return Number(value);
  return 0;
}

export async function handleApi(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/api/health") {
    return json({ ok: true, service: "furframe", simulated: true, turnstile: Boolean(process.env.TURNSTILE_SECRET) });
  }
  if (url.pathname === "/api/config" && request.method === "GET") {
    const siteKey = process.env.TURNSTILE_SITE_KEY?.trim() ?? "";
    const secret = process.env.TURNSTILE_SECRET?.trim() ?? "";
    if (siteKey && secret) {
      return json({ turnstileSiteKey: siteKey, testWidget: false, simulated: true, botCheck: "turnstile" });
    }
    return json({ turnstileSiteKey: "", testWidget: false, simulated: true, botCheck: "local" });
  }
  try {
    return await withDb((q) => route(request, url, q));
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : "Server error" }, 500);
  }
}

type WaitingPetRow = {
  id: string;
  name: string;
  species: unknown;
  age_months: unknown;
  rescue_id: string;
  rescue_name: string;
  photo_url: string;
  daily_cost_cents: unknown;
  goal_cents: unknown;
  p_wait_100: unknown;
  is_demo: unknown;
};

async function waitingPets(q: Query): Promise<Response> {
  const pets = await q<WaitingPetRow>(
    `select id, name, species, age_months, rescue_id, rescue_name, photo_url,
            daily_cost_cents, goal_cents, p_wait_100, is_demo
     from waiting_pets order by p_wait_100 desc, id asc`,
  );
  const fundedRows = await q<{ waiting_pet_id: string; funded_cents: unknown }>(
    `select waiting_pet_id, coalesce(sum(amount_cents), 0) as funded_cents
     from ledger
     where flagged = 0 and kind = 'donation' and waiting_pet_id is not null
     group by waiting_pet_id`,
  );
  const fundedMap = new Map<string, number>();
  for (const row of fundedRows) fundedMap.set(row.waiting_pet_id, num(row.funded_cents));
  return json({
    simulated: true,
    pets: pets.map((p) => {
      const dailyCostCents = num(p.daily_cost_cents);
      const goalCents = num(p.goal_cents) || dailyCostCents * 30;
      const fundedCents = fundedMap.get(p.id) ?? 0;
      return {
        id: p.id,
        name: p.name,
        species: num(p.species) === 2 ? 2 : 1,
        ageMonths: num(p.age_months),
        rescueId: p.rescue_id,
        rescueName: p.rescue_name,
        photoUrl: p.photo_url,
        dailyCostCents,
        goalCents,
        fundedCents,
        remainingCents: Math.max(0, goalCents - fundedCents),
        pWait100: num(p.p_wait_100),
        isDemo: num(p.is_demo) !== 0,
      };
    }),
  });
}

async function route(request: Request, url: URL, q: Query): Promise<Response> {
  if (url.pathname === "/api/impact" && request.method === "GET") return impact(q);
  if (url.pathname === "/api/waiting-pets" && request.method === "GET") return waitingPets(q);

  const cardMatch = url.pathname.match(/^\/api\/cards\/([A-Za-z0-9-]{8,80})$/);
  if (cardMatch && request.method === "GET") {
    const rows = await q<{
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
    }>(
      `select id, pet_name, story, appeal, p30, wait_band, photo_jpeg, rescue_name, waiting_pet_id, created_at
       from ledger where id = $1 and kind = 'card'`,
      [cardMatch[1]],
    );
    const row = rows[0];
    if (!row) return json({ error: "That card was not found." }, 404);
    let waitingPet: Record<string, unknown> | null = null;
    if (row.waiting_pet_id) {
      const petRows = await q<WaitingPetRow>(
        `select id, name, species, age_months, rescue_id, rescue_name, photo_url,
                daily_cost_cents, goal_cents, p_wait_100, is_demo
         from waiting_pets where id = $1`,
        [row.waiting_pet_id],
      );
      const pet = petRows[0];
      if (pet) {
        const fundedRows = await q<{ funded_cents: unknown }>(
          `select coalesce(sum(amount_cents), 0) as funded_cents
           from ledger where flagged = 0 and kind = 'donation' and waiting_pet_id = $1`,
          [pet.id],
        );
        const goalCents = num(pet.goal_cents) || num(pet.daily_cost_cents) * 30;
        const fundedCents = num(fundedRows[0]?.funded_cents);
        waitingPet = {
          id: pet.id,
          name: pet.name,
          species: num(pet.species),
          age_months: num(pet.age_months),
          rescue_id: pet.rescue_id,
          rescue_name: pet.rescue_name,
          photo_url: pet.photo_url,
          daily_cost_cents: num(pet.daily_cost_cents),
          goal_cents: goalCents,
          funded_cents: fundedCents,
          remaining_cents: Math.max(0, goalCents - fundedCents),
          p_wait_100: num(pet.p_wait_100),
        };
      }
    }
    return json({ ...row, waiting_pet: waitingPet, simulated: true });
  }
  if (request.method === "GET" && url.pathname === "/api/form-token") {
    if (!allowsWrite(request.headers)) return json({ error: "Cross-site request blocked." }, 403);
    const ipHash = await hashIp(clientIp(request));
    const id = crypto.randomUUID();
    const issuedAt = Date.now();
    await q(`insert into form_tokens (id, issued_at, ip_hash, used) values ($1, $2, $3, 0)`, [id, issuedAt, ipHash]);
    return json({ id, issuedAt });
  }
  if (request.method !== "POST" || (url.pathname !== "/api/pledge" && url.pathname !== "/api/checkout" && url.pathname !== "/api/cards")) {
    return json({ error: "Not found." }, 404);
  }
  if (!allowsWrite(request.headers)) return json({ error: "Cross-site request blocked." }, 403);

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

  const secret = process.env.TURNSTILE_SECRET?.trim() ?? "";
  const ip = clientIp(request);
  if (secret) {
    const human = await verifyTurnstile(secret, parsed.value.turnstileToken, ip);
    if (!human) return json({ error: "The bot check failed. Refresh the form and try again." }, 400);
  } else if (parsed.value.turnstileToken !== LOCAL_BOT_TOKEN) {
    return json({ error: "Tick the box that says you are a person, then submit again." }, 400);
  }

  const ipHash = await hashIp(ip);
  if (idempotencyKey) {
    const previous = await previousCheckout(q, idempotencyKey);
    if (previous) return previous;
  }
  const now = Date.now();
  const since = now - WRITE_WINDOW_MS;
  const hits = await q<{ n: unknown }>(`select count(*) as n from rate_hits where ip_hash = $1 and created_at > $2`, [ipHash, since]);
  if (num(hits[0]?.n) >= WRITE_LIMIT) {
    return json({ error: "Too many saves from this network. Wait a few minutes." }, 429);
  }
  const tokens = await q<{ issued_at: unknown; used: unknown; ip_hash: string }>(
    `select issued_at, used, ip_hash from form_tokens where id = $1`,
    [parsed.value.formToken],
  );
  const tokenRow = tokens[0];
  if (!tokenRow || num(tokenRow.used) !== 0 || tokenRow.ip_hash !== ipHash) {
    return json({ error: "Open the form again, then submit." }, 400);
  }

  // Server-side lookup of waiting pet and 30-day goal by id. Never trust client-sent remaining/goal amounts.
  let rescueId = parsed.value.rescueId;
  let rescueName = parsed.value.rescueName;
  let effectiveAmountCents = parsed.value.amountCents;
  let waitingPetId = parsed.value.waitingPetId;
  let goalCents: number | null = null;
  let fundedBefore = 0;

  if (waitingPetId) {
    const petRows = await q<WaitingPetRow>(
      `select id, name, species, age_months, rescue_id, rescue_name, photo_url,
              daily_cost_cents, goal_cents, p_wait_100, is_demo
       from waiting_pets where id = $1`,
      [waitingPetId],
    );
    const pet = petRows[0];
    if (!pet) {
      if (parsed.value.kind === "donation") {
        return json({ error: "That waiting pet was not found." }, 404);
      }
      waitingPetId = null;
    } else {
      rescueId = pet.rescue_id as typeof rescueId;
      rescueName = pet.rescue_name;
      goalCents = num(pet.goal_cents) || num(pet.daily_cost_cents) * 30;
      const fundedRows = await q<{ funded_cents: unknown }>(
        `select coalesce(sum(amount_cents), 0) as funded_cents
         from ledger where flagged = 0 and kind = 'donation' and waiting_pet_id = $1`,
        [pet.id],
      );
      fundedBefore = num(fundedRows[0]?.funded_cents);
      if (parsed.value.kind === "donation") {
        const remaining = Math.max(0, goalCents - fundedBefore);
        if (remaining <= 0) {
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

  const duplicates = await q<{ id: string }>(
    `select id from ledger
     where ip_hash = $1 and kind = $2 and pet_name = $3
       and coalesce(waiting_pet_id, '') = $4
       and coalesce(amount_cents, -1) = $5
       and created_at > $6 limit 1`,
    [ipHash, parsed.value.kind, parsed.value.petName, waitingPetId ?? "", effectiveAmountCents ?? -1, new Date(since).toISOString()],
  );
  const flags = heuristicFlags({
    honeypot: parsed.value.honeypot,
    issuedAt: num(tokenRow.issued_at),
    now,
    duplicate: duplicates.length > 0,
  });
  const id = crypto.randomUUID();
  const writeId = crypto.randomUUID();
  await q("begin");
  try {
    if (idempotencyKey) {
      // Reserve the key inside the same transaction as the ledger insert, so a concurrent
      // request with the same key cannot record a second gift.
      const reserved = await q<{ idempotency_key: string }>(
        `insert into checkout_idempotency (idempotency_key, response_json, created_at) values ($1, '', $2)
         on conflict (idempotency_key) do nothing
         returning idempotency_key`,
        [idempotencyKey, now],
      );
      if (reserved.length !== 1) {
        await q("rollback");
        const previous = await previousCheckout(q, idempotencyKey);
        if (previous) return previous;
        return json({ error: "Could not save that simulated record." }, 500);
      }
    }
    const claimed = await q<{ id: string }>(
      `update form_tokens set used = 1, claim_id = $1
       where id = $2 and used = 0 and ip_hash = $3
       returning id`,
      [writeId, parsed.value.formToken, ipHash],
    );
    if (claimed.length !== 1) {
      await q("rollback");
      return json({ error: "Open the form again, then submit." }, 400);
    }
    const rate = await q<{ write_id: string }>(
      `insert into rate_hits (ip_hash, created_at, write_id)
       select $1, $2, $3
       where (select count(*) from rate_hits where ip_hash = $1 and created_at > $4) < $5
       returning write_id`,
      [ipHash, now, writeId, since, WRITE_LIMIT],
    );
    if (rate.length !== 1) {
      await q("rollback");
      return json({ error: "Too many saves from this network. Wait a few minutes." }, 429);
    }
    if (waitingPetId) {
      await q(`select id from waiting_pets where id = $1 for update`, [waitingPetId]);
    }
    const inserted = await q<{ id: string; amount_cents: unknown }>(
      `insert into ledger (
        id, kind, created_at, ip_hash, amount_cents, cadence, rescue_id, rescue_name,
        pet_name, display_name, story, flagged, flag_reasons, appeal, p30, wait_band, photo_jpeg, waiting_pet_id
      )
      select
        $1, $2, $3, $4,
        case
          when $2::text = 'donation' and $18::text is not null then
            least(
              $5::integer,
              greatest(
                0,
                (select case when goal_cents > 0 then goal_cents else daily_cost_cents * 30 end from waiting_pets where id = $18::text)
                - coalesce((select sum(amount_cents) from ledger where flagged = 0 and kind = 'donation' and waiting_pet_id = $18::text), 0)
              )
            )
          else $5::integer
        end,
        $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18::text
      where $2::text <> 'donation'
         or $18::text is null
         or (
           (select case when goal_cents > 0 then goal_cents else daily_cost_cents * 30 end from waiting_pets where id = $18::text)
           - coalesce((select sum(amount_cents) from ledger where flagged = 0 and kind = 'donation' and waiting_pet_id = $18::text), 0)
         ) > 0
      returning id, amount_cents`,
      [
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
        flags.flagged ? 1 : 0,
        flags.reasons.join(","),
        parsed.value.appeal,
        parsed.value.p30,
        parsed.value.waitBand,
        parsed.value.photoJpeg,
        waitingPetId,
      ],
    );
    if (inserted.length !== 1) {
      await q("rollback");
      if (parsed.value.kind === "donation" && waitingPetId && goalCents !== null) {
        const fundedRows = await q<{ funded_cents: unknown }>(
          `select coalesce(sum(amount_cents), 0) as funded_cents
           from ledger where flagged = 0 and kind = 'donation' and waiting_pet_id = $1`,
          [waitingPetId],
        );
        const fundedCents = num(fundedRows[0]?.funded_cents);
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
      return json({ error: "Could not save that simulated record." }, 500);
    }
    effectiveAmountCents = inserted[0]!.amount_cents == null ? null : num(inserted[0]!.amount_cents);
    await q(`delete from rate_hits where created_at < $1`, [now - 60 * 60 * 1000]);
    await q("commit");
  } catch (error) {
    await q("rollback");
    throw error;
  }
  const fundedRowsAfter =
    waitingPetId && goalCents !== null
      ? await q<{ funded_cents: unknown }>(
          `select coalesce(sum(amount_cents), 0) as funded_cents
           from ledger where flagged = 0 and kind = 'donation' and waiting_pet_id = $1`,
          [waitingPetId],
        )
      : [];
  const fundedAfter = fundedRowsAfter.length ? num(fundedRowsAfter[0]?.funded_cents) : fundedBefore;
  const result = {
    ok: true,
    id,
    simulated: true,
    held: flags.flagged,
    reasons: flags.reasons,
    rescueName,
    path: parsed.value.kind === "card" ? `/c/${id}` : null,
    waitingPetId,
    amountCents: effectiveAmountCents,
    goalCents,
    fundedCents: goalCents !== null ? fundedAfter : null,
    remainingCents: goalCents !== null ? Math.max(0, goalCents - fundedAfter) : null,
  };
  if (idempotencyKey) {
    // Two requests with the same key can race past the lookup above. The primary key lets only one
    // store its result; the other returns that stored result instead of its own (unrecorded) attempt.
    await q(`update checkout_idempotency set response_json = $2 where idempotency_key = $1`, [idempotencyKey, JSON.stringify(result)]);
  }
  return json(result);
}

const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,80}$/;

/** Returns the key, null when absent, or false when present but malformed. */
function readIdempotencyKey(body: WriteBody): string | null | false {
  const raw = (body as { idempotencyKey?: unknown }).idempotencyKey;
  if (raw === undefined || raw === null || raw === "") return null;
  return typeof raw === "string" && IDEMPOTENCY_KEY.test(raw) ? raw : false;
}

async function previousCheckout(q: Query, key: string): Promise<Response | null> {
  let rows = await q<{ response_json: string }>(`select response_json from checkout_idempotency where idempotency_key = $1`, [key]);
  for (let attempt = 0; rows[0] && rows[0].response_json === "" && attempt < 50; attempt++) {
    // The winning request reserved the key and is still finishing its write.
    await new Promise((resolve) => setTimeout(resolve, 100));
    rows = await q<{ response_json: string }>(`select response_json from checkout_idempotency where idempotency_key = $1`, [key]);
  }
  if (!rows[0] || rows[0].response_json === "") return null;
  return json({ ...(JSON.parse(rows[0].response_json) as Record<string, unknown>), replayed: true });
}

async function impact(q: Query): Promise<Response> {
  const grouped = await q<{ rescue_name: string; kind: string; n: unknown; cents: unknown }>(
    `select rescue_name, kind, count(*) as n, coalesce(sum(amount_cents), 0) as cents
     from ledger where flagged = 0 group by rescue_name, kind`,
  );
  const flagged = await q<{ n: unknown }>(`select count(*) as n from ledger where flagged = 1`);
  const rescues = new Map<string, { rescue: string; monthlyCents: number; pledgeCount: number; donationCents: number; donationCount: number; cards: number }>();
  for (const row of grouped) {
    const bucket = rescues.get(row.rescue_name) ?? {
      rescue: row.rescue_name,
      monthlyCents: 0,
      pledgeCount: 0,
      donationCents: 0,
      donationCount: 0,
      cards: 0,
    };
    if (row.kind === "pledge") {
      bucket.monthlyCents += num(row.cents);
      bucket.pledgeCount += num(row.n);
    } else if (row.kind === "donation") {
      bucket.donationCents += num(row.cents);
      bucket.donationCount += num(row.n);
    } else if (row.kind === "card") {
      bucket.cards += num(row.n);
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
    flagged: num(flagged[0]?.n),
    rescues: [...rescues.values()],
    generatedAt: new Date().toISOString(),
  });
}
