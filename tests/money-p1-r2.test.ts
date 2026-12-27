/**
 * Codex HOLD on money P1 (issue #18 comment 8107473977) and Claude target decision
 * (comment 8107592731). Public FurFrame runs on the Cloudflare Worker.
 * P1: a recorded Worker gift must replay from the ledger row for the same key.
 * P2: a browser-local gift must keep the key on the gift row, not a separate map.
 */
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { build } from "esbuild";
import { createTestHarness } from "wrangler";

const ORIGIN = "http://127.0.0.1:4173";

type CheckoutBody = {
  ok?: boolean;
  id?: string;
  replayed?: boolean;
  amountCents?: number | null;
  error?: string;
};

function headers(ip: string): Record<string, string> {
  return {
    origin: ORIGIN,
    host: "127.0.0.1:4173",
    "content-type": "application/json",
    "CF-Connecting-IP": ip,
  };
}

function installBrowserStorage(rejectMapWrites: { value: boolean }) {
  const entries = new Map<string, string>();
  (globalThis as { localStorage: Storage }).localStorage = {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (rejectMapWrites.value && key === "furframe-browser-checkout-keys") {
        throw new DOMException("Review quota fault", "QuotaExceededError");
      }
      entries.set(key, String(value));
    },
    removeItem: (key: string) => {
      entries.delete(key);
    },
    clear: () => entries.clear(),
    key: (index: number) => [...entries.keys()][index] ?? null,
    get length() {
      return entries.size;
    },
  } as Storage;
  return entries;
}

function browserDonation(key: string) {
  return {
    kind: "donation",
    amountCents: 300,
    rescueId: "raintree",
    petName: "Review pet",
    displayName: "Review donor",
    waitingPetId: "wait-bruno",
    turnstileToken: "local-human",
    formToken: "review-local-form",
    honeypot: "",
    idempotencyKey: key,
  };
}

async function loadBrowserLedger() {
  const outfile = path.join(os.tmpdir(), `furframe-browser-ledger-r2-${process.pid}.mjs`);
  await build({
    entryPoints: [path.join(process.cwd(), "src/browser-ledger.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile,
    logLevel: "silent",
  });
  return import(pathToFileURL(outfile).href) as Promise<{
    saveBrowserWrite: (body: Record<string, unknown>, issuedAt: number) => { ok: true; id: string } | { ok: false; error: string };
  }>;
}

test("P1 Worker: same checkout key must replay the original receipt", { timeout: 120000 }, async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("challenges.cloudflare.com/turnstile")) {
      return Response.json({ success: true });
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  const server = createTestHarness({
    workers: [
      {
        config: {
          name: "furframe-money-p1-r2",
          main: "./worker/index.ts",
          compatibility_date: "2025-09-23",
          d1_databases: [
            {
              binding: "DB",
              database_name: "furframe-money-p1-r2",
              database_id: "00000000-0000-4000-8000-000000000019",
            },
          ],
        },
        secrets: { TURNSTILE_SECRET: "test-secret" },
      },
    ],
  });

  try {
    await server.listen();
    const worker = server.getWorker<{ DB: D1Database }>();
    const env = await worker.getEnv();

    const getToken = async (ip: string) => {
      const res = await server.fetch(`${ORIGIN}/api/form-token`, { headers: headers(ip) });
      assert.equal(res.status, 200);
      return ((await res.json()) as { id: string }).id;
    };
    const checkout = async (ip: string, formToken: string, key: string, petName: string, waitingPetId: string) => {
      const res = await server.fetch(`${ORIGIN}/api/checkout`, {
        method: "POST",
        headers: headers(ip),
        body: JSON.stringify({
          rescueId: waitingPetId === "wait-bruno" ? "raintree" : "eastmarket",
          petName,
          waitingPetId,
          amountCents: 300,
          turnstileToken: "test-token",
          formToken,
          idempotencyKey: key,
        }),
      });
      return { status: res.status, body: (await res.json()) as CheckoutBody };
    };
    const donationCount = async () => {
      const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ledger WHERE kind = 'donation'`).first<{ n: number }>();
      return row?.n ?? 0;
    };

    await t.test("retry with the same key and token returns the original receipt", async () => {
      const ip = "10.9.0.1";
      const token = await getToken(ip);
      await env.DB.prepare(`UPDATE form_tokens SET issued_at = issued_at - 5000 WHERE id = ?1`).bind(token).run();
      const before = await donationCount();
      const first = await checkout(ip, token, "worker-replay-key", "WorkerMochi", "wait-bruno");
      const retry = await checkout(ip, token, "worker-replay-key", "WorkerMochi", "wait-bruno");
      assert.equal(first.status, 200, JSON.stringify(first.body));
      assert.equal((await donationCount()) - before, 1, "the first gift must be recorded");
      assert.equal(retry.status, 200, `retry must return the original receipt, got ${retry.status} ${JSON.stringify(retry.body)}`);
      assert.equal(retry.body.ok, true);
      assert.equal(retry.body.replayed, true);
      assert.equal(retry.body.id, first.body.id);
      assert.equal(retry.body.amountCents, 300);
      assert.equal((await donationCount()) - before, 1, "retry must not create a second ledger row");
    });

    await t.test("control: concurrent same key records once", async () => {
      const ip = "10.9.0.2";
      const tokenA = await getToken(ip);
      const tokenB = await getToken(ip);
      await env.DB.prepare(`UPDATE form_tokens SET issued_at = issued_at - 5000 WHERE id IN (?1, ?2)`).bind(tokenA, tokenB).run();
      const before = await donationCount();
      const [a, b] = await Promise.all([
        checkout(ip, tokenA, "worker-concurrent-key", "WorkerRace", "wait-tessa"),
        checkout(ip, tokenB, "worker-concurrent-key", "WorkerRace", "wait-tessa"),
      ]);
      assert.equal(a.status, 200, JSON.stringify(a.body));
      assert.equal(b.status, 200, JSON.stringify(b.body));
      assert.equal(a.body.id, b.body.id);
      assert.equal([a.body.replayed, b.body.replayed].filter(Boolean).length, 1);
      assert.equal((await donationCount()) - before, 1);
    });
  } finally {
    await server.close();
    globalThis.fetch = originalFetch;
  }
});

test("P2: browser key-map write failure then retry must not create a second row", { timeout: 10000 }, async () => {
  const rejectMapWrites = { value: false };
  const entries = installBrowserStorage(rejectMapWrites);
  const { saveBrowserWrite } = await loadBrowserLedger();
  const body = browserDonation("review-browser-storage-fault");
  rejectMapWrites.value = true;
  const first = saveBrowserWrite(body, Date.now() - 3000);
  const firstRows = JSON.parse(entries.get("furframe-browser-ledger") || "[]") as { id: string }[];
  rejectMapWrites.value = false;
  const retry = saveBrowserWrite(body, Date.now() - 3000);
  const finalRows = JSON.parse(entries.get("furframe-browser-ledger") || "[]") as { id: string }[];
  assert.equal(first.ok, true);
  assert.equal(firstRows.length, 1);
  assert.equal(retry.ok, true);
  assert.equal(retry.ok && first.ok ? retry.id : "", first.ok ? first.id : "", "retry must return the original ledger id");
  assert.equal(finalRows.length, 1, "retry must not create a second ledger row");
});

test("P2 control: browser-local normal replay returns the same id", { timeout: 10000 }, async () => {
  const rejectMapWrites = { value: false };
  const entries = installBrowserStorage(rejectMapWrites);
  const { saveBrowserWrite } = await loadBrowserLedger();
  const body = browserDonation("review-browser-normal");
  const first = saveBrowserWrite(body, Date.now() - 3000);
  const second = saveBrowserWrite(body, Date.now() - 3000);
  const rows = JSON.parse(entries.get("furframe-browser-ledger") || "[]") as { id: string }[];
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(first.ok && second.ok ? first.id : "", second.ok ? second.id : "");
  assert.equal(rows.length, 1);
});
