import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Plugin } from "vite";
import { heuristicFlags, parseWrite, WRITE_LIMIT, WRITE_WINDOW_MS, type WriteBody } from "../shared/ledger";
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
};

type Store = { ledger: Row[]; tokens: Token[]; hits: Hit[] };

const FILE = join(process.cwd(), ".dev-data", "ledger.json");
let chain: Promise<unknown> = Promise.resolve();

function edit<T>(fn: (store: Store) => T | Promise<T>): Promise<T> {
  const run = chain.then(async () => {
    mkdirSync(join(process.cwd(), ".dev-data"), { recursive: true });
    let store: Store = { ledger: [], tokens: [], hits: [] };
    try {
      store = JSON.parse(readFileSync(FILE, "utf8")) as Store;
    } catch {
      store = { ledger: [], tokens: [], hits: [] };
    }
    const result = await fn(store);
    writeFileSync(FILE, JSON.stringify(store));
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
    const row = await edit((store) => store.ledger.find((item) => item.id === cardMatch[1] && item.kind === "card"));
    if (!row) return send(res, 404, { error: "That card was not found." });
    return send(res, 200, {
      id: row.id,
      pet_name: row.pet_name,
      story: row.story,
      appeal: row.appeal,
      p30: row.p30,
      wait_band: row.wait_band,
      photo_jpeg: row.photo_jpeg,
      rescue_name: row.rescue_name,
      created_at: row.created_at,
      simulated: true,
    });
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

  const parsed = parseWrite(body);
  if (!parsed.ok) return send(res, 400, { error: parsed.error });
  const human = await verifyTurnstile(TURNSTILE_TEST_SECRET, parsed.value.turnstileToken, "127.0.0.1");
  if (!human) return send(res, 400, { error: "The bot check failed. Refresh the form and try again." });

  const now = Date.now();
  const since = now - WRITE_WINDOW_MS;
  const result = await edit((store) => {
    store.hits = store.hits.filter((hit) => hit.createdAt >= now - 60 * 60 * 1000);
    const recent = store.hits.filter((hit) => hit.ipHash === "local" && hit.createdAt > since).length;
    if (recent >= WRITE_LIMIT) return { error: "Too many saves from this network. Wait a few minutes.", status: 429 as const };
    const token = store.tokens.find((item) => item.id === parsed.value.formToken);
    if (!token || token.used) return { error: "Open the form again, then submit.", status: 400 as const };
    const duplicate = store.ledger.some(
      (row) =>
        row.ip_hash === "local" &&
        row.kind === parsed.value.kind &&
        row.pet_name === parsed.value.petName &&
        (row.amount_cents ?? -1) === (parsed.value.amountCents ?? -1) &&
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
      amount_cents: parsed.value.amountCents,
      cadence: parsed.value.cadence,
      rescue_id: parsed.value.rescueId,
      rescue_name: parsed.value.rescueName,
      pet_name: parsed.value.petName,
      display_name: parsed.value.displayName,
      story: parsed.value.story,
      flagged: flags.flagged ? 1 : 0,
      flag_reasons: flags.reasons.join(","),
      appeal: parsed.value.appeal,
      p30: parsed.value.p30,
      wait_band: parsed.value.waitBand,
      photo_jpeg: parsed.value.photoJpeg,
    });
    store.hits.push({ ipHash: "local", createdAt: now });
    return { ok: true as const, id, held: flags.flagged, reasons: flags.reasons, rescueName: parsed.value.rescueName };
  });
  if ("error" in result) return send(res, result.status ?? 400, { error: result.error });
  return send(res, 200, {
    ...result,
    simulated: true,
    path: parsed.value.kind === "card" ? `/c/${result.id}` : null,
  });
}
