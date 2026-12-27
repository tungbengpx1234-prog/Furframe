/**
 * Package A tests (Issue #18):
 * - Unique photos across all demo waiting pets and user samples; BENCHMARK_ROUNDING (31.5)
 * - Worker + D1 API: share card waiting_pet metadata, checkout, idempotency, $15 cap
 * - Browser 390px on local Worker + D1:
 *   * Shows waiting pet photo, name, 1-line why-picked, progress
 *   * Removes "Lite appeal ... about 7 in 10"
 *   * Primary "Help feed <name> (demo)", secondary "Make one for your pet"
 *   * Donating from card reuses /api/checkout and reaches receipt in < 30s
 *   * Double click does not record twice
 *   * Already fully funded ($15) card invites helping another pet
 *   * Name field starts empty with placeholder (no "MochiSunny")
 * - Dev server /api/waiting-pets returns 200 (no 404)
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createTestHarness } from "wrangler";
import { BENCHMARK_STATS, DEMO_WAITING_PET_SPECS } from "../shared/fundraising.ts";
import { SAMPLES } from "../src/samples.ts";

const CHROME = [
  process.env.CHROME_PATH,
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].find((p) => p && existsSync(p));

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function killTree(proc: ChildProcess | null) {
  if (!proc?.pid) return;
  try {
    process.kill(-proc.pid, "SIGTERM");
  } catch {
    try {
      proc.kill("SIGTERM");
    } catch {
      /* already exited */
    }
  }
}

test("Package A data invariants: unique photos for every pet and sample, plus BENCHMARK_ROUNDING 31.5", () => {
  assert.equal(BENCHMARK_STATS.top20AgeRuleBestTieBreakPct, 31.5);

  const sampleFiles = new Set(SAMPLES.map((s) => s.file));
  const waitingFiles = new Set<string>();
  for (const pet of DEMO_WAITING_PET_SPECS) {
    assert.ok(!waitingFiles.has(pet.photoUrl), `Duplicate waiting pet photo: ${pet.photoUrl} (${pet.id})`);
    assert.ok(!sampleFiles.has(pet.photoUrl), `Waiting pet ${pet.id} shares sample photo ${pet.photoUrl}`);
    waitingFiles.add(pet.photoUrl);
    const diskPath = join(process.cwd(), "public", pet.photoUrl.replace(/^\//, ""));
    assert.ok(existsSync(diskPath), `Missing photo file on disk: ${diskPath}`);
  }
  assert.equal(waitingFiles.size, DEMO_WAITING_PET_SPECS.length);
});

test("Worker + D1 API: share card returns waiting pet details, checkout updates progress, duplicate key does not double-record, and $15 caps", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("challenges.cloudflare.com/turnstile")) {
      return Response.json({ success: true });
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  const server = createTestHarness({
    workers: [
      {
        config: {
          name: "furframe-goi-a",
          main: "./worker/index.ts",
          compatibility_date: "2025-09-23",
          d1_databases: [
            {
              binding: "DB",
              database_name: "furframe-goi-a",
              database_id: "00000000-0000-4000-8000-000000000019",
            },
          ],
        },
        secrets: { TURNSTILE_SECRET: "1x0000000000000000000000000000000AA" },
      },
    ],
  });

  const origin = "http://127.0.0.1:4173";
  const hdrs = (ip: string) => ({
    origin,
    host: "127.0.0.1:4173",
    "content-type": "application/json",
    "CF-Connecting-IP": ip,
  });

  try {
    await server.listen();
    const worker = server.getWorker<{ DB: D1Database }>();
    const health = await server.fetch(`${origin}/api/health`);
    assert.equal(health.status, 200);
    const env = await worker.getEnv();

    const issueToken = async (ip: string) => {
      const r = await server.fetch(`${origin}/api/form-token`, { headers: hdrs(ip) });
      assert.equal(r.status, 200);
      const b = (await r.json()) as { id: string };
      await env.DB.prepare(`UPDATE form_tokens SET issued_at = issued_at - 5000 WHERE id = ?1`).bind(b.id).run();
      return b.id;
    };

    // 1. Create a share card linked to wait-tessa
    const cardToken = await issueToken("10.9.0.1");
    const cardRes = await server.fetch(`${origin}/api/cards`, {
      method: "POST",
      headers: hdrs("10.9.0.1"),
      body: JSON.stringify({
        rescueId: "raintree",
        petName: "Mochi",
        story: "Mochi is helping feed Tessa.",
        waitingPetId: "wait-tessa",
        appeal: 53.1,
        waitBand: "about 7 in 10",
        photoJpeg: "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
        turnstileToken: "test-token",
        formToken: cardToken,
      }),
    });
    assert.equal(cardRes.status, 200);
    const cardCreated = (await cardRes.json()) as { ok: boolean; id: string; path: string };
    assert.equal(cardCreated.ok, true);

    // 2. GET /api/cards/:id includes photo_url, rescue_id, p_wait_100, funded_cents
    const getRes = await server.fetch(`${origin}/api/cards/${cardCreated.id}`, { headers: hdrs("10.9.0.2") });
    assert.equal(getRes.status, 200);
    const cardData = (await getRes.json()) as {
      waiting_pet: { id: string; name: string; photo_url: string; rescue_id: string; p_wait_100: number; goal_cents: number; funded_cents: number; remaining_cents: number };
    };
    assert.equal(cardData.waiting_pet.id, "wait-tessa");
    assert.equal(cardData.waiting_pet.photo_url, "/samples/tessa-mixed.jpg");
    assert.equal(cardData.waiting_pet.rescue_id, "raintree");
    assert.ok(cardData.waiting_pet.p_wait_100 > 0.7);
    assert.equal(cardData.waiting_pet.funded_cents, 0);
    assert.equal(cardData.waiting_pet.goal_cents, 1500);

    // 3. Donate $3 from share card with idempotencyKey + replay same key -> only $3 recorded
    const payToken = await issueToken("10.9.0.2");
    const idemKey = "share-card-idem-1";
    const payBody = JSON.stringify({
      rescueId: "raintree",
      petName: "Mochi",
      displayName: "Friend",
      waitingPetId: "wait-tessa",
      amountCents: 300,
      turnstileToken: "test-token",
      formToken: payToken,
      idempotencyKey: idemKey,
    });
    const pay1 = await server.fetch(`${origin}/api/checkout`, { method: "POST", headers: hdrs("10.9.0.2"), body: payBody });
    const pay2 = await server.fetch(`${origin}/api/checkout`, { method: "POST", headers: hdrs("10.9.0.2"), body: payBody });
    assert.equal(pay1.status, 200);
    assert.equal(pay2.status, 200);
    const b1 = (await pay1.json()) as { ok: boolean; fundedCents: number; id: string };
    const b2 = (await pay2.json()) as { ok: boolean; fundedCents: number; id: string };
    assert.equal(b1.fundedCents, 300);
    assert.equal(b2.fundedCents, 300);
    assert.equal(b1.id, b2.id);

    // 4. Fund remaining $12 -> reaches $15 goal; next donation returns 409
    const payToken2 = await issueToken("10.9.0.3");
    const payFull = await server.fetch(`${origin}/api/checkout`, {
      method: "POST",
      headers: hdrs("10.9.0.3"),
      body: JSON.stringify({
        rescueId: "raintree",
        petName: "Mochi",
        displayName: "Friend2",
        waitingPetId: "wait-tessa",
        amountCents: 1200,
        turnstileToken: "test-token",
        formToken: payToken2,
        idempotencyKey: "share-card-idem-2",
      }),
    });
    assert.equal(payFull.status, 200);
    const bFull = (await payFull.json()) as { fundedCents: number; remainingCents: number };
    assert.equal(bFull.fundedCents, 1500);
    assert.equal(bFull.remainingCents, 0);

    const payToken3 = await issueToken("10.9.0.4");
    const overPay = await server.fetch(`${origin}/api/checkout`, {
      method: "POST",
      headers: hdrs("10.9.0.4"),
      body: JSON.stringify({
        rescueId: "raintree",
        petName: "Mochi",
        displayName: "Friend3",
        waitingPetId: "wait-tessa",
        amountCents: 300,
        turnstileToken: "test-token",
        formToken: payToken3,
        idempotencyKey: "share-card-idem-3",
      }),
    });
    assert.equal(overPay.status, 409);

    const afterGet = await server.fetch(`${origin}/api/cards/${cardCreated.id}`, { headers: hdrs("10.9.0.4") });
    const afterData = (await afterGet.json()) as { waiting_pet: { funded_cents: number; remaining_cents: number } };
    assert.equal(afterData.waiting_pet.funded_cents, 1500);
    assert.equal(afterData.waiting_pet.remaining_cents, 0);
  } finally {
    globalThis.fetch = originalFetch;
    await server.close();
  }
});

class CdpPage {
  private id = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private ws: WebSocket;
  private constructor(ws: WebSocket) {
    this.ws = ws;
  }
  static async open(url: string): Promise<CdpPage> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("CDP socket failed"));
    });
    const page = new CdpPage(ws);
    ws.onmessage = (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && page.pending.has(msg.id)) {
        const p = page.pending.get(msg.id)!;
        page.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message));
        else p.resolve(msg.result);
      }
    };
    return page;
  }
  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
  async eval<T = any>(expression: string): Promise<T> {
    const result = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.text + " " + (result.exceptionDetails.exception?.description ?? ""));
    }
    return result.result.value as T;
  }
  async waitFor(expression: string, timeout = 30000): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      try {
        if (await this.eval(`Boolean(${expression})`)) return;
      } catch {
        /* navigating */
      }
      await sleep(150);
    }
    throw new Error(`Timed out waiting for: ${expression}`);
  }
  close() {
    this.ws.close();
  }
}

test("Browser 390px on local Worker + D1: share card donate (<30s), double-click safe, already-funded invite, and no MochiSunny", { skip: !CHROME }, async () => {
  const port = 8793;
  const baseUrl = `http://127.0.0.1:${port}`;
  const persistDir = mkdtempSync(join(tmpdir(), "furframe-goi-a-d1-"));
  const chromeProfile = mkdtempSync(join(tmpdir(), "furframe-goi-a-chrome-"));
  const debugPort = 9243;

  const wranglerProc: ChildProcess = spawn(
    process.platform === "win32" ? "npx.cmd" : "npx",
    [
      "wrangler",
      "dev",
      "--local",
      "--port",
      String(port),
      "--ip",
      "127.0.0.1",
      "--persist-to",
      persistDir,
      "--var",
      "TURNSTILE_SITE_KEY:1x00000000000000000000AA",
      "--var",
      "TURNSTILE_SECRET:1x0000000000000000000000000000000AA",
    ],
    { stdio: ["ignore", "pipe", "pipe"], detached: true },
  );

  let chromeProc: ChildProcess | null = null;
  let page: CdpPage | null = null;

  try {
    const readyDeadline = Date.now() + 30000;
    while (Date.now() < readyDeadline) {
      try {
        const r = await fetch(`${baseUrl}/api/health`);
        if (r.ok) break;
      } catch {
        /* booting */
      }
      await sleep(300);
    }
    const health = await fetch(`${baseUrl}/api/health`);
    assert.equal(health.status, 200, "Local Worker + D1 did not start");

    const hdrs = { origin: baseUrl, "content-type": "application/json" };
    const getTok = async () => {
      const r = await fetch(`${baseUrl}/api/form-token`, { headers: hdrs });
      const b = (await r.json()) as { id: string };
      return b.id;
    };

    const tCard1 = await getTok();
    const tCard2 = await getTok();
    const tFundBruno = await getTok();
    await sleep(2200);

    const c1Res = await fetch(`${baseUrl}/api/cards`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({
        rescueId: "raintree",
        petName: "Mochi",
        story: "Mochi is helping feed Tessa.",
        waitingPetId: "wait-tessa",
        appeal: 53.1,
        waitBand: "about 7 in 10",
        photoJpeg: "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
        turnstileToken: "test-token",
        formToken: tCard1,
      }),
    });
    const c1 = (await c1Res.json()) as { ok: boolean; id: string; path: string };
    assert.equal(c1.ok, true);

    const fundBrunoRes = await fetch(`${baseUrl}/api/checkout`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({
        rescueId: "raintree",
        petName: "Mochi",
        displayName: "Seed",
        waitingPetId: "wait-bruno",
        amountCents: 1500,
        turnstileToken: "test-token",
        formToken: tFundBruno,
        idempotencyKey: "seed-bruno-full-15",
      }),
    });
    assert.equal(fundBrunoRes.status, 200);

    const c2Res = await fetch(`${baseUrl}/api/cards`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({
        rescueId: "raintree",
        petName: "Mochi",
        story: "Mochi is helping feed Bruno.",
        waitingPetId: "wait-bruno",
        appeal: 45.4,
        waitBand: "about 4 in 10",
        photoJpeg: "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
        turnstileToken: "test-token",
        formToken: tCard2,
      }),
    });
    const c2 = (await c2Res.json()) as { ok: boolean; id: string; path: string };
    assert.equal(c2.ok, true);

    chromeProc = spawn(
      CHROME!,
      [
        `--remote-debugging-port=${debugPort}`,
        `--user-data-dir=${chromeProfile}`,
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu",
        "--window-size=390,844",
        "about:blank",
      ],
      { stdio: ["ignore", "pipe", "pipe"], detached: true },
    );
    let targetUrl = "";
    const chromeDeadline = Date.now() + 15000;
    while (Date.now() < chromeDeadline) {
      try {
        const list = (await fetch(`http://127.0.0.1:${debugPort}/json/list`).then((r) => r.json())) as { type: string; webSocketDebuggerUrl?: string }[];
        const tab = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        if (tab?.webSocketDebuggerUrl) {
          targetUrl = tab.webSocketDebuggerUrl;
          break;
        }
      } catch {
        /* booting */
      }
      await sleep(200);
    }
    assert.ok(targetUrl, "Chrome CDP target did not open");
    page = await CdpPage.open(targetUrl);
    await page.send("Page.enable");
    await page.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });

    await page.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `
        window.turnstile = {
          render: (_el, opts) => {
            setTimeout(() => opts.callback("test-turnstile-token"), 30);
            return "mock-widget-1";
          },
          remove: () => {}
        };
      `,
    });

    // (a) Open share card for Tessa at 390px and time until test receipt
    const t0 = Date.now();
    await page.send("Page.navigate", { url: `${baseUrl}${c1.path}` });
    await page.waitFor("document.getElementById('fund-submit') !== null && document.getElementById('share-waiting-photo') !== null");

    const cardCheck = await page.eval<{
      waitingName: string;
      photoSrc: string;
      whyLine: string;
      progress: string;
      primaryText: string;
      primaryQuiet: boolean;
      secondaryText: string;
      secondaryQuiet: boolean;
      hasLiteAppeal: boolean;
    }>(`(() => {
      const img = document.getElementById('share-waiting-photo');
      const primary = document.getElementById('fund-submit');
      const secondary = document.getElementById('share-make-one');
      const bodyText = document.body.innerText;
      return {
        waitingName: document.getElementById('share-waiting-name')?.textContent?.trim() || '',
        photoSrc: img?.getAttribute('src') || '',
        whyLine: document.getElementById('share-why-line')?.textContent?.trim() || '',
        progress: document.getElementById('share-progress')?.textContent?.trim() || '',
        primaryText: primary?.textContent?.trim() || '',
        primaryQuiet: primary?.classList.contains('button-quiet') || false,
        secondaryText: secondary?.textContent?.trim() || '',
        secondaryQuiet: secondary?.classList.contains('button-quiet') || false,
        hasLiteAppeal: bodyText.includes('Lite appeal'),
      };
    })()`);

    assert.equal(cardCheck.waitingName, "Tessa");
    assert.equal(cardCheck.photoSrc, "/samples/tessa-mixed.jpg");
    assert.ok(cardCheck.whyLine.length > 15, "Expected 1-line why-picked explanation");
    assert.ok(cardCheck.progress.includes("$15") && cardCheck.progress.includes("$0"));
    assert.equal(cardCheck.primaryText, "Help feed Tessa (demo)");
    assert.equal(cardCheck.primaryQuiet, false);
    assert.equal(cardCheck.secondaryText, "Make one for your pet");
    assert.equal(cardCheck.secondaryQuiet, true);
    assert.equal(cardCheck.hasLiteAppeal, false, "Lite appeal line must be removed from share card");

    // Double-click #fund-submit rapidly
    await sleep(120);
    await page.eval(`(() => {
      const btn = document.getElementById('fund-submit');
      btn.click();
      btn.click();
    })()`);

    await page.waitFor("document.getElementById('fund-status')?.textContent?.includes('Simulated receipt recorded')");
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 30_000, `Share card to receipt took ${elapsedMs}ms (>= 30s)`);

    const progressAfter = await page.eval<string>("document.getElementById('share-progress')?.textContent?.trim() || ''");
    assert.ok(progressAfter.includes("Funded so far: $3"), `Expected $3 after double click, got: ${progressAfter}`);

    const verifyCard = (await fetch(`${baseUrl}/api/cards/${c1.id}`).then((r) => r.json())) as {
      waiting_pet: { funded_cents: number };
    };
    assert.equal(verifyCard.waiting_pet.funded_cents, 300, "Double click must not record twice in D1");

    // (b) Already fully funded share card ($15) invites helping another pet
    await page.send("Page.navigate", { url: `${baseUrl}${c2.path}` });
    await page.waitFor("document.getElementById('share-fully-funded') !== null");
    const fundedCheck = await page.eval<{ hasNotice: boolean; hasHelpAnother: boolean; hasSubmit: boolean }>(`({
      hasNotice: Boolean(document.getElementById('share-fully-funded')),
      hasHelpAnother: (document.getElementById('share-help-another')?.textContent || '').includes('Help another waiting pet'),
      hasSubmit: Boolean(document.getElementById('fund-submit')),
    })`);
    assert.equal(fundedCheck.hasNotice, true);
    assert.equal(fundedCheck.hasHelpAnother, true);
    assert.equal(fundedCheck.hasSubmit, false);

    // (c) Name field starts empty with placeholder (no "MochiSunny")
    await page.send("Page.navigate", { url: `${baseUrl}/start` });
    await page.waitFor("document.getElementById('start-try-samples') !== null");
    await page.eval("document.getElementById('start-try-samples').click()");
    await page.waitFor("document.querySelectorAll('#start-grid figure').length >= 2", 30000);
    const nameCheck = await page.eval<{ val: string; placeholder: string; matchedPhoto: string }>(`(() => {
      const inp = document.getElementById('start-pet-name');
      const waitImg = document.querySelector('#start-waiting-host img');
      return {
        val: inp ? inp.value : 'MISSING',
        placeholder: inp ? inp.placeholder : '',
        matchedPhoto: waitImg ? waitImg.getAttribute('src') || '' : '',
      };
    })()`);
    assert.equal(nameCheck.val, "", "Name input must start empty even after loading samples");
    assert.equal(nameCheck.placeholder, "e.g. Sunny");
    assert.ok(
      nameCheck.matchedPhoto !== "/samples/labrador.jpg" && nameCheck.matchedPhoto !== "/samples/spaniel.jpg",
      `Matched waiting pet photo (${nameCheck.matchedPhoto}) must not duplicate sample photos`,
    );
  } finally {
    page?.close();
    killTree(chromeProc);
    killTree(wranglerProc);
    await sleep(300);
    rmSync(persistDir, { recursive: true, force: true });
    rmSync(chromeProfile, { recursive: true, force: true });
  }
});

test("Dev server /api/waiting-pets returns 200 with unique-photo demo pets (no 404)", async () => {
  const port = 5183;
  const viteProc = spawn(
    process.platform === "win32" ? "npx.cmd" : "npx",
    ["vite", "--host", "127.0.0.1", "--port", String(port), "--strictPort"],
    { stdio: ["ignore", "pipe", "pipe"], detached: true },
  );
  try {
    const deadline = Date.now() + 20000;
    let res: Response | null = null;
    while (Date.now() < deadline) {
      try {
        res = await fetch(`http://127.0.0.1:${port}/api/waiting-pets`);
        if (res.ok) break;
      } catch {
        /* booting */
      }
      await sleep(250);
    }
    assert.ok(res && res.status === 200, `Expected 200 from dev /api/waiting-pets, got ${res?.status}`);
    const body = (await res!.json()) as { simulated: boolean; pets: { id: string; photoUrl: string }[] };
    assert.equal(body.simulated, true);
    assert.equal(body.pets.length, DEMO_WAITING_PET_SPECS.length);
    const urls = new Set(body.pets.map((p) => p.photoUrl));
    assert.equal(urls.size, DEMO_WAITING_PET_SPECS.length);
  } finally {
    killTree(viteProc);
    await sleep(200);
  }
});
