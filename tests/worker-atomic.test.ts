/**
 * Concurrent Worker write checks for the fundraising ledger:
 * goal sums, single-use form tokens, and the per-network write quota.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createTestHarness } from "wrangler";
import { WRITE_LIMIT } from "../shared/ledger.ts";

const ORIGIN = "http://127.0.0.1:4173";

type Harness = ReturnType<typeof createTestHarness>;

function headers(ip: string): Record<string, string> {
  return {
    origin: ORIGIN,
    host: "127.0.0.1:4173",
    "content-type": "application/json",
    "CF-Connecting-IP": ip,
  };
}

async function getToken(server: Harness, ip: string): Promise<string> {
  const res = await server.fetch(`${ORIGIN}/api/form-token`, { headers: headers(ip) });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { id: string };
  return body.id;
}

async function checkout(
  server: Harness,
  ip: string,
  formToken: string,
  amountCents: number,
  petName: string,
): Promise<Response> {
  return server.fetch(`${ORIGIN}/api/checkout`, {
    method: "POST",
    headers: headers(ip),
    body: JSON.stringify({
      rescueId: "eastmarket",
      petName,
      waitingPetId: "wait-clove",
      amountCents,
      turnstileToken: "test-token",
      formToken,
    }),
  });
}

test("Worker writes stay atomic under concurrent checkout requests", { timeout: 120000 }, async (t) => {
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
          name: "furframe-atomic",
          main: "./worker/index.ts",
          compatibility_date: "2025-09-23",
          d1_databases: [
            {
              binding: "DB",
              database_name: "furframe-atomic",
              database_id: "00000000-0000-4000-8000-000000000018",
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
    const health = await server.fetch(`${ORIGIN}/api/health`);
    assert.equal(health.status, 200);
    const env = await worker.getEnv();

    await t.test("two concurrent $60 gifts cannot push a $60 goal ledger to $120", async () => {
      const tokenA = await getToken(server, "10.1.0.1");
      const tokenB = await getToken(server, "10.1.0.2");
      await env.DB.prepare(`UPDATE form_tokens SET issued_at = issued_at - 5000`).run();
      const [a, b] = await Promise.all([
        checkout(server, "10.1.0.1", tokenA, 6000, "Ada"),
        checkout(server, "10.1.0.2", tokenB, 6000, "Bea"),
      ]);
      const statuses = [a.status, b.status].sort();
      assert.ok(statuses.includes(200), `expected one accepted gift, got ${a.status} and ${b.status}`);
      const funded = await env.DB.prepare(
        `SELECT COALESCE(SUM(amount_cents), 0) AS funded_cents
         FROM ledger WHERE flagged = 0 AND kind = 'donation' AND waiting_pet_id = 'wait-clove'`,
      ).first<{ funded_cents: number }>();
      assert.ok((funded?.funded_cents ?? 0) <= 6000, `ledger sum ${funded?.funded_cents} exceeded goal 6000`);
      const list = await server.fetch(`${ORIGIN}/api/waiting-pets`);
      const pets = (await list.json()) as { pets: { id: string; fundedCents: number; goalCents: number }[] };
      const clove = pets.pets.find((p) => p.id === "wait-clove")!;
      assert.ok(clove.fundedCents <= clove.goalCents);
    });

    await t.test("one form token creates at most one ledger record", async () => {
      const token = await getToken(server, "10.1.1.1");
      await env.DB.prepare(`UPDATE form_tokens SET issued_at = issued_at - 5000 WHERE id = ?1`).bind(token).run();
      const before = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ledger`).first<{ n: number }>();
      const pledge = (amountCents: number, petName: string) =>
        server.fetch(`${ORIGIN}/api/pledge`, {
          method: "POST",
          headers: headers("10.1.1.1"),
          body: JSON.stringify({
            rescueId: "harbor",
            petName,
            amountCents,
            turnstileToken: "test-token",
            formToken: token,
          }),
        });
      const [a, b] = await Promise.all([pledge(300, "Cara"), pledge(500, "Cara")]);
      const okCount = [a, b].filter((res) => res.status === 200).length;
      assert.equal(okCount, 1, `expected one successful write, got ${a.status} and ${b.status}`);
      const after = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ledger`).first<{ n: number }>();
      assert.equal((after?.n ?? 0) - (before?.n ?? 0), 1);
      const used = await env.DB.prepare(`SELECT used FROM form_tokens WHERE id = ?1`).bind(token).first<{ used: number }>();
      assert.equal(used?.used, 1);
    });

    await t.test("quota 9 accepts at most one more write", async () => {
      const ip = "10.1.2.1";
      const ipHashBuf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`furframe-v1|${ip}`));
      const ipHash = [...new Uint8Array(ipHashBuf)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
      const now = Date.now();
      const stmts = [];
      for (let i = 0; i < WRITE_LIMIT - 1; i++) {
        stmts.push(env.DB.prepare(`INSERT INTO rate_hits (ip_hash, created_at, write_id) VALUES (?1, ?2, ?3)`).bind(ipHash, now - i, `seed-${i}`));
      }
      await env.DB.batch(stmts);
      const tokenA = await getToken(server, ip);
      const tokenB = await getToken(server, ip);
      await env.DB.prepare(`UPDATE form_tokens SET issued_at = issued_at - 5000 WHERE ip_hash = ?1`).bind(ipHash).run();
      const before = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ledger WHERE ip_hash = ?1`).bind(ipHash).first<{ n: number }>();
      const [a, b] = await Promise.all([
        server.fetch(`${ORIGIN}/api/pledge`, {
          method: "POST",
          headers: headers(ip),
          body: JSON.stringify({
            rescueId: "harbor",
            petName: "QuotaA",
            amountCents: 300,
            turnstileToken: "test-token",
            formToken: tokenA,
          }),
        }),
        server.fetch(`${ORIGIN}/api/pledge`, {
          method: "POST",
          headers: headers(ip),
          body: JSON.stringify({
            rescueId: "harbor",
            petName: "QuotaB",
            amountCents: 100,
            turnstileToken: "test-token",
            formToken: tokenB,
          }),
        }),
      ]);
      const accepted = [a, b].filter((res) => res.status === 200).length;
      assert.ok(accepted <= 1, `quota 9 accepted ${accepted} extra writes (${a.status}, ${b.status})`);
      const after = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ledger WHERE ip_hash = ?1`).bind(ipHash).first<{ n: number }>();
      assert.ok((after?.n ?? 0) - (before?.n ?? 0) <= 1);
      const hits = await env.DB.prepare(`SELECT COUNT(*) AS n FROM rate_hits WHERE ip_hash = ?1 AND created_at > ?2`)
        .bind(ipHash, now - 10 * 60 * 1000)
        .first<{ n: number }>();
      assert.ok((hits?.n ?? 0) <= WRITE_LIMIT, `rate hits ${hits?.n} exceeded ${WRITE_LIMIT}`);
    });
  } finally {
    await server.close();
    globalThis.fetch = originalFetch;
  }
});
