import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Plugin } from "vite";
import { demoWaitingPets } from "../shared/fundraising";
import { heuristicFlags, parseWrite, type CleanWrite, WRITE_LIMIT, WRITE_WINDOW_MS, type WriteBody } from "../shared/ledger";
import { TURNSTILE_TEST_SECRET, TURNSTILE_TEST_SITE_KEY, verifyTurnstile } from "../shared/turnstile";

type Token = { id: string; issuedAt: number; ipHash: string; used: boolean };
type Hit = { ipHash: string; createdAt: number };
type Row = {
  id: string;
  kind: string;
  created_at: string;
  ip_hash: string;
  amount_cents: number | null;
  cadence: string | null;
  rescue_id: string;
  rescue_name: string;
  pet_name: string;
  display_name: string;
  story: string;
  flagged: number;
  flag_reasons: string;
  appeal: number | null;
  p30: number | null;
  wait_band: string;
  photo_jpeg: string | null;
  waiting_pet_id?: string | null;
  idempotency_key?: string | null;
  /** Original requested amount before the server capped the gift to the remaining goal. */
  requested_amount_cents?: number | null;
};

/**
 * Dev checkout replay identity: the same idempotency key only replays the stored receipt when the
 * original request matches. The amount is compared with the original requested amount (before the
 * goal cap), so an exact retry and a capped retry both replay, while a changed amount or pet is a
 * different gift. Legacy rows without requested_amount_cents fall back to the recorded amount.
 */
function devCheckoutMatches(row: Row, incoming: CleanWrite): boolean {
  if (
    row.kind !== incoming.kind ||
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
    const pet = demoWaitingPets().find((item) => item.id === incoming.waitingPetId);
    if (pet) expectedRescueId = pet.rescueId;
  }
  return (row.rescue_id ?? null) === expectedRescueId;
}

type Store = { ledger: Row[]; tokens: Token[]; hits: Hit[] };

const ledgerFile = () => join(process.cwd(), ".dev-data", "ledger.json");
let chain: Promise<unknown> = Promise.resolve();

function edit<T>(fn: (store: Store) => T | Promise<T>): Promise<T> {
  const run = chain.then(async () => {
    mkdirSync(join(process.cwd(), ".dev-data"), { recursive: true });
    let store: Store = { ledger: [], tokens: [], hits: [] };
    try {
      store = JSON.parse(readFileSync(ledgerFile(), "utf8")) as Store;
    } catch {
      store = { ledger: [], tokens: [], hits: [] };
    }
    const result = await fn(store);
    writeFileSync(ledgerFile(), JSON.stringify(store));
    return result;
  });
  chain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function send(res: import("node:http").ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(body));
}

function fundedForPet(ledger: Row[], waitingPetId: string): number {
  let total = 0;
  for (const row of ledger) {
    if (!row.flagged && row.kind === "donation" && row.waiting_pet_id === waitingPetId) {
      total += row.amount_cents ?? 0;
    }
  }
  return total;
}

export function devApi(): Plugin {
  return {
    name: "furframe-dev-api",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const url = new URL(req.url || "/", "http://127.0.0.1");
        if (!url.pathname.startsWith("/api/")) return next();
        try {
          await handle(req, res, url);
        } catch (error) {
          send(res, 500, { error: error instanceof Error ? error.message : "Server error" });
        }
      });
    },
  };
}

async function readBody(req: import("node:http").IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

async function handle(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse, url: URL) {
  if (url.pathname === "/api/health") return send(res, 200, { ok: true, service: "furframe-dev", simulated: true, turnstile: true });
  if (url.pathname === "/api/config") {
    return send(res, 200, { turnstileSiteKey: TURNSTILE_TEST_SITE_KEY, testWidget: true, simulated: true });
  }
  if (url.pathname === "/api/waiting-pets" && req.method === "GET") {
    const body = await edit((store) => {
      const pets = demoWaitingPets().map((pet) => {
        const fundedCents = fundedForPet(store.ledger, pet.id);
        return {
          ...pet,
          fundedCents,
        };
      });
      return { simulated: true, pets };
    });
    return send(res, 200, body);
  }
  if (url.pathname === "/api/impact" && req.method === "GET") {
    const body = await edit((store) => {
      const rescues = new Map<string, { rescue: string; monthlyCents: number; pledgeCount: number; donationCents: number; donationCount: number; cards: number }>();
      let flagged = 0;
      for (const row of store.ledger) {
        if (row.flagged) {
          flagged += 1;
          continue;
        }
        const bucket = rescues.get(row.rescue_name) ?? {
          rescue: row.rescue_name,
          monthlyCents: 0,
          pledgeCount: 0,
          donationCents: 0,
          donationCount: 0,
          cards: 0,
        };
        if (row.kind === "pledge") {
          bucket.monthlyCents += row.amount_cents ?? 0;
          bucket.pledgeCount += 1;
        } else if (row.kind === "donation") {
          bucket.donationCents += row.amount_cents ?? 0;
          bucket.donationCount += 1;
        } else if (row.kind === "card") bucket.cards += 1;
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
      return {
        simulated: true,
        monthlyCents,
        pledgeCount,
        donationCents,
        donationCount,
        cards,
        flagged,
        rescues: [...rescues.values()],
        generatedAt: new Date().toISOString(),
      };
    });
    return send(res, 200, body);
  }

  const cardMatch = url.pathname.match(/^\/api\/cards\/([A-Za-z0-9-]{8,80})$/);
  if (cardMatch && req.method === "GET") {
    const body = await edit((store) => {
      const row = store.ledger.find((item) => item.id === cardMatch[1] && item.kind === "card");
      if (!row) return null;
      let waitingPet: Record<string, unknown> | null = null;
      if (row.waiting_pet_id) {
        const pet = demoWaitingPets().find((item) => item.id === row.waiting_pet_id);
        if (pet) {
          const fundedCents = fundedForPet(store.ledger, pet.id);
          waitingPet = {
            id: pet.id,
            name: pet.name,
            species: pet.species,
            age_months: pet.ageMonths,
            rescue_id: pet.rescueId,
            rescue_name: pet.rescueName,
            photo_url: pet.photoUrl,
            daily_cost_cents: pet.dailyCostCents,
            goal_cents: pet.goalCents,
            funded_cents: fundedCents,
            remaining_cents: Math.max(0, pet.goalCents - fundedCents),
            p_wait_100: pet.pWait100,
          };
        }
      }
      return {
        id: row.id,
        pet_name: row.pet_name,
        story: row.story,
        appeal: row.appeal,
        p30: row.p30,
        wait_band: row.wait_band,
        photo_jpeg: row.photo_jpeg,
        rescue_name: row.rescue_name,
        waiting_pet_id: row.waiting_pet_id ?? null,
        waiting_pet: waitingPet,
        created_at: row.created_at,
        simulated: true,
      };
    });
    if (!body) return send(res, 404, { error: "That card was not found." });
    return send(res, 200, body);
  }

  if (req.method === "GET" && url.pathname === "/api/form-token") {
    const id = crypto.randomUUID();
    const issuedAt = Date.now();
    await edit((store) => {
      store.tokens.push({ id, issuedAt, ipHash: "local", used: false });
    });
    return send(res, 200, { id, issuedAt });
  }

  if (req.method !== "POST") return send(res, 404, { error: "Not found." });
  const raw = await readBody(req);
  if (raw.length > 700_000) return send(res, 413, { error: "That upload is too large." });
  let body: WriteBody;
  try {
    body = JSON.parse(raw) as WriteBody;
  } catch {
    return send(res, 400, { error: "Send JSON." });
  }
  if (url.pathname === "/api/pledge") body.kind = "pledge";
  else if (url.pathname === "/api/checkout") body.kind = "donation";
  else if (url.pathname === "/api/cards") body.kind = "card";
  else return send(res, 404, { error: "Not found." });

  const rawKey = (body as { idempotencyKey?: unknown }).idempotencyKey;
  const idempotencyKey =
    url.pathname === "/api/checkout" && typeof rawKey === "string" && rawKey.trim().length > 0
      ? rawKey.trim().slice(0, 128)
      : null;

  const parsed = parseWrite(body);
  if (!parsed.ok) return send(res, 400, { error: parsed.error });
  const human = await verifyTurnstile(TURNSTILE_TEST_SECRET, parsed.value.turnstileToken, "127.0.0.1");
  if (!human) return send(res, 400, { error: "The bot check failed. Refresh the form and try again." });

  const now = Date.now();
  const since = now - WRITE_WINDOW_MS;
  const result = await edit((store) => {
    if (idempotencyKey) {
      const existing = store.ledger.find((row) => row.kind === "donation" && row.idempotency_key === idempotencyKey);
      if (existing && !devCheckoutMatches(existing, parsed.value)) {
        return { error: "That idempotency key was already used for a different gift.", status: 409 as const };
      }
      if (existing) {
        const pet = existing.waiting_pet_id ? demoWaitingPets().find((p) => p.id === existing.waiting_pet_id) : null;
        const fundedCents = pet ? fundedForPet(store.ledger, pet.id) : null;
        const goalCents = pet ? pet.goalCents : null;
        return {
          ok: true as const,
          id: existing.id,
          held: existing.flagged === 1,
          reasons: existing.flag_reasons ? existing.flag_reasons.split(",") : [],
          rescueName: existing.rescue_name,
          amountCents: existing.amount_cents,
          goalCents,
          fundedCents,
          remainingCents: goalCents != null && fundedCents != null ? Math.max(0, goalCents - fundedCents) : null,
        };
      }
    }
    store.hits = store.hits.filter((hit) => hit.createdAt >= now - 60 * 60 * 1000);
    const recent = store.hits.filter((hit) => hit.ipHash === "local" && hit.createdAt > since).length;
    if (recent >= WRITE_LIMIT) return { error: "Too many saves from this network. Wait a few minutes.", status: 429 as const };
    const token = store.tokens.find((item) => item.id === parsed.value.formToken);
    if (!token || token.used) return { error: "Open the form again, then submit.", status: 400 as const };

    let effectiveAmountCents = parsed.value.amountCents;
    const requestedAmountCents = parsed.value.amountCents;
    let rescueId = parsed.value.rescueId;
    let rescueName = parsed.value.rescueName;
    const waitingPet = parsed.value.waitingPetId ? demoWaitingPets().find((p) => p.id === parsed.value.waitingPetId) : null;
    if (parsed.value.waitingPetId && !waitingPet) {
      return { error: "That waiting pet was not found.", status: 404 as const };
    }
    if (waitingPet) {
      rescueId = waitingPet.rescueId;
      rescueName = waitingPet.rescueName;
      if (parsed.value.kind === "donation") {
        const fundedBefore = fundedForPet(store.ledger, waitingPet.id);
        const remainingBefore = Math.max(0, waitingPet.goalCents - fundedBefore);
        if (remainingBefore <= 0) {
          return { error: `${waitingPet.name} already reached its 30-day care goal.`, status: 409 as const };
        }
        if (effectiveAmountCents != null && effectiveAmountCents > remainingBefore) {
          effectiveAmountCents = remainingBefore;
        }
      }
    }

    const duplicate = store.ledger.some(
      (row) =>
        row.ip_hash === "local" &&
        row.kind === parsed.value.kind &&
        row.pet_name === parsed.value.petName &&
        (row.waiting_pet_id ?? "") === (parsed.value.waitingPetId ?? "") &&
        (row.amount_cents ?? -1) === (effectiveAmountCents ?? -1) &&
        row.created_at > new Date(since).toISOString(),
    );
    const flags = heuristicFlags({
      honeypot: parsed.value.honeypot,
      issuedAt: token.issuedAt,
      now,
      duplicate,
    });
    token.used = true;
    const id = crypto.randomUUID();
    store.ledger.push({
      id,
      kind: parsed.value.kind,
      created_at: new Date(now).toISOString(),
      ip_hash: "local",
      amount_cents: effectiveAmountCents,
      cadence: parsed.value.cadence,
      rescue_id: rescueId,
      rescue_name: rescueName,
      pet_name: parsed.value.petName,
      display_name: parsed.value.displayName,
      story: parsed.value.story,
      flagged: flags.flagged ? 1 : 0,
      flag_reasons: flags.reasons.join(","),
      appeal: parsed.value.appeal,
      p30: parsed.value.p30,
      wait_band: parsed.value.waitBand,
      photo_jpeg: parsed.value.photoJpeg,
      waiting_pet_id: parsed.value.waitingPetId,
      idempotency_key: idempotencyKey,
      requested_amount_cents: requestedAmountCents,
    });
    store.hits.push({ ipHash: "local", createdAt: now });
    const fundedAfter = waitingPet ? fundedForPet(store.ledger, waitingPet.id) : null;
    const goalAfter = waitingPet ? waitingPet.goalCents : null;
    return {
      ok: true as const,
      id,
      held: flags.flagged,
      reasons: flags.reasons,
      rescueName,
      amountCents: effectiveAmountCents,
      goalCents: goalAfter,
      fundedCents: fundedAfter,
      remainingCents: goalAfter != null && fundedAfter != null ? Math.max(0, goalAfter - fundedAfter) : null,
    };
  });
  if ("error" in result) return send(res, result.status ?? 400, { error: result.error });
  return send(res, 200, {
    ...result,
    simulated: true,
    path: parsed.value.kind === "card" ? `/c/${result.id}` : null,
  });
}
