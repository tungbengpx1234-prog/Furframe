/**
 * Issue #18 money P1 round 2/3 (Codex 8108080246).
 * Worker must look up an existing idempotency_key before calling Turnstile Siteverify:
 * - Matching retry replays the original receipt even when the single-use Turnstile token
 *   would now fail Siteverify with timeout-or-duplicate.
 * - Duplicate key with a different body is rejected without adding a row or leaking receipt data.
 * - New key with a failed Turnstile check is rejected (400) with no ledger write.
 * - Cross-site requests remain blocked (403).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createTestHarness } from "wrangler";

const ORIGIN = "http://127.0.0.1:4173";

type CheckoutBody = {
  ok?: boolean;
  id?: string;
  replayed?: boolean;
  amountCents?: number | null;
  rescueName?: string;
  waitingPetId?: string | null;
  error?: string;
};

function headers(ip: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    origin: ORIGIN,
    host: "127.0.0.1:4173",
    "content-type": "application/json",
    "CF-Connecting-IP": ip,
    ...extra,
  };
}

test("P1 Worker round 2: replay uses ledger lookup before Turnstile Siteverify", { timeout: 120000 }, async (t) => {
  let siteverifyMode: "pass" | "duplicate" | "invalid" = "pass";
  let siteverifyCalls = 0;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("challenges.cloudflare.com/turnstile/v0/siteverify")) {
      siteverifyCalls++;
      if (siteverifyMode === "pass") {
        return Response.json({ success: true });
      }
      if (siteverifyMode === "duplicate") {
        return Response.json({ success: false, "error-codes": ["timeout-or-duplicate"] });
      }
      return Response.json({ success: false, "error-codes": ["invalid-input-response"] });
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  const server = createTestHarness({
    root: process.cwd(),
    workers: [
      {
        config: {
          name: "ff-r3",
          main: "./worker/index.ts",
          compatibility_date: "2025-09-23",
          vars: { TURNSTILE_SECRET: "test-secret" },
          d1_databases: [
            {
              binding: "DB",
              database_name: "ff-r3",
              database_id: "00000000-0000-4000-8000-000000000023",
            },
          ],
        },
      },
    ],
  });

  try {
    await server.listen();
    const worker = server.getWorker<{ DB: D1Database }>("ff-r3");
    const env = await worker.getEnv();

    const getToken = async (ip: string) => {
      const res = await worker.fetch(`${ORIGIN}/api/form-token`, { headers: headers(ip) });
      assert.equal(res.status, 200);
      const tokenId = ((await res.json()) as { id: string }).id;
      await env.DB.prepare(`UPDATE form_tokens SET issued_at = issued_at - 5000 WHERE id = ?1`).bind(tokenId).run();
      return tokenId;
    };

    const checkout = async (
      ip: string,
      payload: Record<string, unknown>,
      extraHeaders: Record<string, string> = {},
    ) => {
      const res = await worker.fetch(`${ORIGIN}/api/checkout`, {
        method: "POST",
        headers: headers(ip, extraHeaders),
        body: JSON.stringify(payload),
      });
      return { status: res.status, body: (await res.json()) as CheckoutBody };
    };

    const donationCount = async () => {
      const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ledger WHERE kind = 'donation'`).first<{ n: number }>();
      return row?.n ?? 0;
    };

    const ip = "10.18.0.1";
    const key = "worker-turnstile-replay-key";
    let firstId = "";
    let firstToken = "";

    await t.test("1. first checkout with Siteverify success records 1 gift and saves key", async () => {
      siteverifyMode = "pass";
      siteverifyCalls = 0;
      firstToken = await getToken(ip);
      const before = await donationCount();
      const first = await checkout(ip, {
        rescueId: "raintree",
        petName: "BrunoReplay",
        displayName: "Donor One",
        waitingPetId: "wait-bruno",
        amountCents: 300,
        turnstileToken: "one-time-token",
        formToken: firstToken,
        idempotencyKey: key,
      });
      assert.equal(first.status, 200, JSON.stringify(first.body));
      assert.equal(first.body.ok, true);
      assert.ok(first.body.id);
      assert.equal(first.body.amountCents, 300);
      assert.equal(siteverifyCalls, 1, "new write must call Siteverify");
      assert.equal((await donationCount()) - before, 1, "first write must insert 1 gift");
      const saved = await env.DB.prepare(`SELECT id, idempotency_key FROM ledger WHERE id = ?1`)
        .bind(first.body.id)
        .first<{ id: string; idempotency_key: string | null }>();
      assert.equal(saved?.idempotency_key, key);
      firstId = first.body.id!;
    });

    await t.test("2. retry with same key/body/token replays receipt even when Siteverify returns timeout-or-duplicate", async () => {
      siteverifyMode = "duplicate";
      siteverifyCalls = 0;
      const before = await donationCount();
      const retry = await checkout(ip, {
        rescueId: "raintree",
        petName: "BrunoReplay",
        displayName: "Donor One",
        waitingPetId: "wait-bruno",
        amountCents: 300,
        turnstileToken: "one-time-token",
        formToken: firstToken,
        idempotencyKey: key,
      });
      assert.equal(retry.status, 200, `expected 200 replay, got ${retry.status} ${JSON.stringify(retry.body)}`);
      assert.equal(retry.body.ok, true);
      assert.equal(retry.body.replayed, true);
      assert.equal(retry.body.id, firstId);
      assert.equal(retry.body.amountCents, 300);
      assert.equal(siteverifyCalls, 0, "matched replay must not depend on re-verifying a single-use token");
      assert.equal(await donationCount(), before, "replay must not add a second ledger row");
    });

    await t.test("3. same key with a different body is rejected without adding a row or leaking receipt data", async () => {
      const before = await donationCount();
      siteverifyMode = "pass";
      const freshToken = await getToken(ip);
      const diffAmount = await checkout(ip, {
        rescueId: "raintree",
        petName: "BrunoReplay",
        displayName: "Donor One",
        waitingPetId: "wait-bruno",
        amountCents: 500,
        turnstileToken: "fresh-token",
        formToken: freshToken,
        idempotencyKey: key,
      });
      assert.equal(diffAmount.status, 409, `expected 409 on mismatched body, got ${diffAmount.status} ${JSON.stringify(diffAmount.body)}`);
      assert.equal(diffAmount.body.id, undefined, "must not leak recorded id on mismatch");
      assert.equal(diffAmount.body.replayed, undefined);
      assert.equal(diffAmount.body.amountCents, undefined);
      assert.equal(await donationCount(), before, "mismatch must not add a ledger row");

      // Mismatch with a redeemed/invalid token fails bot check and leaks nothing
      siteverifyMode = "duplicate";
      const diffPetBadToken = await checkout(ip, {
        rescueId: "raintree",
        petName: "OtherPet",
        displayName: "Donor One",
        waitingPetId: "wait-bruno",
        amountCents: 300,
        turnstileToken: "one-time-token",
        formToken: freshToken,
        idempotencyKey: key,
      });
      assert.equal(diffPetBadToken.status, 400);
      assert.equal(diffPetBadToken.body.id, undefined);
      assert.equal(await donationCount(), before);

      // Origin protection still blocks cross-site even for an existing key/body
      const crossSite = await checkout(
        ip,
        {
          rescueId: "raintree",
          petName: "BrunoReplay",
          displayName: "Donor One",
          waitingPetId: "wait-bruno",
          amountCents: 300,
          turnstileToken: "one-time-token",
          formToken: firstToken,
          idempotencyKey: key,
        },
        { "sec-fetch-site": "cross-site" },
      );
      assert.equal(crossSite.status, 403);
      assert.equal(crossSite.body.id, undefined);
    });

    await t.test("4. control: new key with failed Turnstile check returns 400 and writes no ledger row", async () => {
      siteverifyMode = "invalid";
      siteverifyCalls = 0;
      const before = await donationCount();
      const token = await getToken(ip);
      const denied = await checkout(ip, {
        rescueId: "raintree",
        petName: "BlockedPet",
        displayName: "Donor Two",
        waitingPetId: "wait-bruno",
        amountCents: 300,
        turnstileToken: "bad-token",
        formToken: token,
        idempotencyKey: "worker-new-key-bad-token",
      });
      assert.equal(denied.status, 400, JSON.stringify(denied.body));
      assert.match(denied.body.error ?? "", /bot check failed/i);
      assert.equal(siteverifyCalls, 1, "new key must run Siteverify");
      assert.equal(await donationCount(), before, "rejected new key must not insert into ledger");
    });
  } finally {
    await server.close();
    globalThis.fetch = originalFetch;
  }
});
