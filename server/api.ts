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

async function route(request: Request, url: URL, q: Query): Promise<Response> {
  if (url.pathname === "/api/impact" && request.method === "GET") return impact(q);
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
      created_at: string;
    }>(
      `select id, pet_name, story, appeal, p30, wait_band, photo_jpeg, rescue_name, created_at
       from ledger where id = $1 and kind = 'card'`,
      [cardMatch[1]],
    );
    const row = rows[0];
    if (!row) return json({ error: "That card was not found." }, 404);
    return json({ ...row, simulated: true });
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
  const duplicates = await q<{ id: string }>(
    `select id from ledger
     where ip_hash = $1 and kind = $2 and pet_name = $3 and coalesce(amount_cents, -1) = $4
       and created_at > $5 limit 1`,
    [ipHash, parsed.value.kind, parsed.value.petName, parsed.value.amountCents ?? -1, new Date(since).toISOString()],
  );
  const flags = heuristicFlags({
    honeypot: parsed.value.honeypot,
    issuedAt: num(tokenRow.issued_at),
    now,
    duplicate: duplicates.length > 0,
  });
  const id = crypto.randomUUID();
  await q("begin");
  try {
    await q(
      `insert into ledger (
        id, kind, created_at, ip_hash, amount_cents, cadence, rescue_id, rescue_name,
        pet_name, display_name, story, flagged, flag_reasons, appeal, p30, wait_band, photo_jpeg
      ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
      [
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
      ],
    );
    await q(`update form_tokens set used = 1 where id = $1`, [parsed.value.formToken]);
    await q(`insert into rate_hits (ip_hash, created_at) values ($1, $2)`, [ipHash, now]);
    await q(`delete from rate_hits where created_at < $1`, [now - 60 * 60 * 1000]);
    await q("commit");
  } catch (error) {
    await q("rollback");
    throw error;
  }
  return json({
    ok: true,
    id,
    simulated: true,
    held: flags.flagged,
    reasons: flags.reasons,
    rescueName: parsed.value.rescueName,
    path: parsed.value.kind === "card" ? `/c/${id}` : null,
  });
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
