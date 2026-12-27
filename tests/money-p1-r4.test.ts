/**
 * Issue #18 money P1 round 3/3 (Codex 8108580719).
 * When the server caps a donation to the remaining goal (requested 1500, recorded 300),
 * replaying the exact original body/key/form-token must return the recorded receipt (300, same id)
 * without redeeming the single-use Turnstile token again.
 * Controls: capped amount 300 replay is a different body (409); other amounts / pet / IP mismatch (409);
 * post-batch receipt-query fault then recovery; new key with invalid bot check (400);
 * concurrent same key records once; normalized capped replay; legacy rows without request identity.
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
  remainingCents?: number | null;
  error?: string;
  reviewInjectedFailure?: boolean;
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

test("P1 Worker round 3: capped original request replay recovers the recorded receipt", { timeout: 180000 }, async (t) => {
  let siteverifyMode: "pass" | "duplicate" | "invalid" = "pass";
  let siteverifyCalls = 0;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("challenges.cloudflare.com/turnstile/v0/siteverify")) {
      siteverifyCalls++;
      if (siteverifyMode === "pass") return Response.json({ success: true });
      if (siteverifyMode === "duplicate") {
        return Response.json({ success: false, "error-codes": ["timeout-or-duplicate"] });
      }
      return Response.json({ success: false, "error-codes": ["invalid-input-response"] });
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  const d1 = (name: string, id: string) => [
    { binding: "DB", database_name: name, database_id: id },
  ];
  const server = createTestHarness({
    root: process.cwd(),
    workers: [
      {
        config: {
          name: "ff-r4",
          main: "./worker/index.ts",
          compatibility_date: "2025-09-23",
          vars: { TURNSTILE_SECRET: "test-secret" },
          d1_databases: d1("ff-r4", "00000000-0000-4000-8000-000000000024"),
        },
      },
      {
        config: {
          name: "ff-r4-fault",
          main: "./tests/money-p1-r4-fault-entry.ts",
          compatibility_date: "2025-09-23",
          vars: { TURNSTILE_SECRET: "test-secret" },
          d1_databases: d1("ff-r4-fault", "00000000-0000-4000-8000-000000000025"),
        },
      },
    ],
  });

  try {
    await server.listen();
    const worker = server.getWorker<{ DB: D1Database }>("ff-r4");
    const env = await worker.getEnv();
    const faultWorker = server.getWorker<{ DB: D1Database }>("ff-r4-fault");
    const faultEnv = await faultWorker.getEnv();

    type W = typeof worker;
    const getToken = async (w: W, db: D1Database, ip: string) => {
      const res = await w.fetch(`${ORIGIN}/api/form-token`, { headers: headers(ip) });
      assert.equal(res.status, 200);
      const tokenId = ((await res.json()) as { id: string }).id;
      await db.prepare(`UPDATE form_tokens SET issued_at = issued_at - 5000 WHERE id = ?1`).bind(tokenId).run();
      return tokenId;
    };

    const checkout = async (
      w: W,
      ip: string,
      payload: Record<string, unknown>,
      extraHeaders: Record<string, string> = {},
    ) => {
      const res = await w.fetch(`${ORIGIN}/api/checkout`, {
        method: "POST",
        headers: headers(ip, extraHeaders),
        body: JSON.stringify(payload),
      });
      return {
        status: res.status,
        body: (await res.json()) as CheckoutBody,
        committed: res.headers.get("x-review-batch-committed"),
        faultUsed: res.headers.get("x-review-fault-used"),
      };
    };

    const reset = async (db: D1Database) => {
      await db.batch(
        ["DELETE FROM ledger", "DELETE FROM form_tokens", "DELETE FROM rate_hits", "DELETE FROM write_guard"].map((sql) =>
          db.prepare(sql),
        ),
      );
    };
    const ledgerCount = async (db: D1Database) =>
      (await db.prepare(`SELECT COUNT(*) AS n FROM ledger`).first<{ n: number }>())?.n ?? 0;

    const seedExisting1200 = async (db: D1Database) => {
      await db
        .prepare(
          `INSERT INTO ledger(id,kind,created_at,ip_hash,amount_cents,rescue_id,rescue_name,pet_name,display_name,flagged,waiting_pet_id)
           VALUES('r4-existing-care','donation','2026-01-01T00:00:00Z','other-existing-donor',1200,'raintree','Rain Tree Shelter (demo)','Existing donor pet','Existing donor',0,'wait-bruno')`,
        )
        .run();
    };

    const ip = "10.18.0.4";
    const donation = (key: string, formToken: string, extra: Record<string, unknown> = {}) => ({
      rescueId: "raintree",
      petName: "BrunoCapped",
      displayName: "Donor Four",
      waitingPetId: "wait-bruno",
      amountCents: 300,
      turnstileToken: "one-time-token",
      formToken,
      idempotencyKey: key,
      ...extra,
    });

    // Warm up so the Worker migration has created the ledger table.
    await worker.fetch(`${ORIGIN}/api/waiting-pets`, { headers: headers(ip) });
    await faultWorker.fetch(`${ORIGIN}/api/waiting-pets`, { headers: headers(ip) });

    const key = "r4-capped-original-key";
    let cappedId = "";
    let cappedBody: Record<string, unknown> = {};

    await t.test("1. capped first checkout: requested 1500 with 1200 already funded records 300", async () => {
      await reset(env.DB);
      await seedExisting1200(env.DB);
      siteverifyMode = "pass";
      siteverifyCalls = 0;
      const formToken = await getToken(worker, env.DB, ip);
      cappedBody = donation(key, formToken, { amountCents: 1500 });
      const first = await checkout(worker, ip, cappedBody);
      assert.equal(first.status, 200, JSON.stringify(first.body));
      assert.equal(first.body.amountCents, 300);
      assert.equal(first.body.remainingCents, 0);
      assert.equal(siteverifyCalls, 1);
      assert.equal(await ledgerCount(env.DB), 2);
      const row = await env.DB.prepare(`SELECT id, amount_cents FROM ledger WHERE idempotency_key = ?1`)
        .bind(key)
        .first<{ id: string; amount_cents: number }>();
      assert.equal(row?.amount_cents, 300);
      cappedId = first.body.id!;
      assert.equal(row?.id, cappedId);
    });

    await t.test("2. exact original body/key/form-token replay returns receipt 300 with same id and no Siteverify", async () => {
      siteverifyMode = "duplicate";
      siteverifyCalls = 0;
      const before = await ledgerCount(env.DB);
      const replay = await checkout(worker, ip, cappedBody);
      assert.equal(replay.status, 200, `expected 200 replay, got ${replay.status} ${JSON.stringify(replay.body)}`);
      assert.equal(replay.body.ok, true);
      assert.equal(replay.body.replayed, true);
      assert.equal(replay.body.id, cappedId);
      assert.equal(replay.body.amountCents, 300, "receipt must report the recorded (capped) amount");
      assert.equal(siteverifyCalls, 0, "original-body replay must not redeem Turnstile again");
      assert.equal(await ledgerCount(env.DB), before);
    });

    await t.test("3. normalized equivalent of the capped original request also replays", async () => {
      siteverifyMode = "duplicate";
      siteverifyCalls = 0;
      const normalized = {
        ...cappedBody,
        petName: "  BrunoCapped ",
        amountCents: 1500.4,
        rescueId: "harbor",
      };
      const replay = await checkout(worker, ip, normalized);
      assert.equal(replay.status, 200, `expected 200 normalized replay, got ${replay.status} ${JSON.stringify(replay.body)}`);
      assert.equal(replay.body.id, cappedId);
      assert.equal(replay.body.amountCents, 300);
      assert.equal(siteverifyCalls, 0);
    });

    await t.test("4. same key with a genuinely different body is rejected (409) and leaks nothing", async () => {
      const before = await ledgerCount(env.DB);
      for (const variant of [
        { name: "recorded capped amount 300", body: { ...cappedBody, amountCents: 300 } },
        { name: "other amount 1400", body: { ...cappedBody, amountCents: 1400 } },
        { name: "other pet", body: { ...cappedBody, petName: "OtherPet" } },
      ]) {
        siteverifyMode = "pass";
        siteverifyCalls = 0;
        const fresh = await getToken(worker, env.DB, ip);
        const res = await checkout(worker, ip, { ...variant.body, formToken: fresh });
        assert.equal(res.status, 409, `${variant.name}: expected 409, got ${res.status} ${JSON.stringify(res.body)}`);
        assert.equal(res.body.id, undefined, `${variant.name}: must not leak id`);
        assert.equal(res.body.replayed, undefined);
        assert.equal(res.body.amountCents, undefined);
      }
      // Different source IP with the original body is a different request.
      siteverifyMode = "pass";
      const ipRes = await checkout(worker, "10.18.0.9", cappedBody);
      assert.equal(ipRes.status, 409, JSON.stringify(ipRes.body));
      assert.equal(ipRes.body.id, undefined);

      // Different body with a redeemed token fails the bot check (400), leaks nothing.
      siteverifyMode = "duplicate";
      const bad = await checkout(worker, ip, { ...cappedBody, amountCents: 300 });
      assert.equal(bad.status, 400);
      assert.equal(bad.body.id, undefined);

      // Cross-site stays blocked before Siteverify.
      siteverifyCalls = 0;
      const cross = await checkout(worker, ip, cappedBody, { "sec-fetch-site": "cross-site" });
      assert.equal(cross.status, 403);
      assert.equal(siteverifyCalls, 0);
      assert.equal(await ledgerCount(env.DB), before);
    });

    await t.test("5. control: new key with invalid Turnstile returns 400 and writes nothing", async () => {
      siteverifyMode = "invalid";
      siteverifyCalls = 0;
      const before = await ledgerCount(env.DB);
      const token = await getToken(worker, env.DB, ip);
      const denied = await checkout(worker, ip, donation("r4-new-key-bad-token", token, { waitingPetId: "wait-tessa", amountCents: 1500 }));
      assert.equal(denied.status, 400, JSON.stringify(denied.body));
      assert.match(denied.body.error ?? "", /bot check failed/i);
      assert.equal(siteverifyCalls, 1);
      assert.equal(await ledgerCount(env.DB), before);
    });

    await t.test("6. control: loss after commit (post-batch receipt query fault) then capped recovery", async () => {
      await reset(faultEnv.DB);
      await seedExisting1200(faultEnv.DB);
      siteverifyMode = "pass";
      const token = await getToken(faultWorker, faultEnv.DB, ip);
      const body = donation("r4-capped-postbatch-key", token, { amountCents: 1500 });
      const failed = await checkout(faultWorker, ip, body, { "x-review-fault": "post-batch-read" });
      assert.equal(failed.status, 500, JSON.stringify(failed.body));
      assert.equal(failed.committed, "true");
      assert.equal(failed.faultUsed, "true");
      const rows = (await faultEnv.DB.prepare(`SELECT id, amount_cents FROM ledger WHERE idempotency_key = ?1`)
        .bind("r4-capped-postbatch-key")
        .all<{ id: string; amount_cents: number }>()).results;
      assert.equal(rows.length, 1);
      assert.equal(rows[0].amount_cents, 300);

      siteverifyMode = "duplicate";
      siteverifyCalls = 0;
      const recovered = await checkout(faultWorker, ip, body);
      assert.equal(recovered.status, 200, `expected 200 recovery, got ${recovered.status} ${JSON.stringify(recovered.body)}`);
      assert.equal(recovered.body.replayed, true);
      assert.equal(recovered.body.id, rows[0].id);
      assert.equal(recovered.body.amountCents, 300);
      assert.equal(siteverifyCalls, 0);
      assert.equal(await ledgerCount(faultEnv.DB), 2);
    });

    await t.test("7. control: concurrent same key on a capped donation records once", async () => {
      await reset(env.DB);
      await seedExisting1200(env.DB);
      siteverifyMode = "pass";
      const ta = await getToken(worker, env.DB, ip);
      const tb = await getToken(worker, env.DB, ip);
      const [ra, rb] = await Promise.all([
        checkout(worker, ip, donation("r4-capped-concurrent-key", ta, { amountCents: 1500 })),
        checkout(worker, ip, donation("r4-capped-concurrent-key", tb, { amountCents: 1500 })),
      ]);
      assert.equal(ra.status, 200, JSON.stringify(ra.body));
      assert.equal(rb.status, 200, JSON.stringify(rb.body));
      assert.equal(ra.body.id, rb.body.id);
      assert.equal([ra, rb].filter((r) => r.body.replayed === true).length, 1);
      const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ledger WHERE idempotency_key = ?1`)
        .bind("r4-capped-concurrent-key")
        .first<{ n: number }>();
      assert.equal(n?.n, 1);
      assert.equal(await ledgerCount(env.DB), 2);
    });

    await t.test("8. legacy row without stored request identity keeps the previous strict amount match", async () => {
      await reset(env.DB);
      siteverifyMode = "pass";
      const token = await getToken(worker, env.DB, ip);
      const body = donation("r4-legacy-key", token, { waitingPetId: "wait-tessa", amountCents: 300 });
      const first = await checkout(worker, ip, body);
      assert.equal(first.status, 200, JSON.stringify(first.body));
      // Simulate a row written before the request-identity column existed.
      const cols = (await env.DB.prepare(`PRAGMA table_info(ledger)`).all<{ name: string }>()).results.map((c) => c.name);
      if (cols.includes("requested_amount_cents")) {
        await env.DB.prepare(`UPDATE ledger SET requested_amount_cents = NULL WHERE idempotency_key = ?1`)
          .bind("r4-legacy-key")
          .run();
      }
      siteverifyMode = "duplicate";
      siteverifyCalls = 0;
      const same = await checkout(worker, ip, body);
      assert.equal(same.status, 200, JSON.stringify(same.body));
      assert.equal(same.body.id, first.body.id);
      assert.equal(siteverifyCalls, 0);
      siteverifyMode = "pass";
      const other = await checkout(worker, ip, { ...body, amountCents: 600 });
      assert.equal(other.status, 409, JSON.stringify(other.body));
      assert.equal(other.body.id, undefined);
    });
  } finally {
    await server.close();
    globalThis.fetch = originalFetch;
  }
});
