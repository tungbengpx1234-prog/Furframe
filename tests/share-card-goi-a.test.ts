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
    await page.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: process.env.FURFRAME_EVIDENCE_DIR ? 1 : 2, mobile: true });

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

    assert.equal(cardCheck.waitingName, "Help feed Tessa");
    assert.equal(cardCheck.photoSrc, "/samples/tessa-mixed.jpg");
    assert.ok(cardCheck.whyLine.length > 15, "Expected 1-line why-picked explanation");
    assert.ok(cardCheck.progress.includes("$15") && cardCheck.progress.includes("$0"));
    assert.equal(cardCheck.primaryText, "Help feed Tessa (demo)");
    assert.equal(cardCheck.primaryQuiet, false);
    assert.equal(cardCheck.secondaryText, "Make one for your pet");
    assert.equal(cardCheck.secondaryQuiet, true);
    assert.equal(cardCheck.hasLiteAppeal, false, "Lite appeal line must be removed from share card");

    // First 390x844 screen, no scroll: Tessa title + large photo first, short progress, donate button fully inside viewport.
    const firstScreen = await page.eval<{
      scrollY: number; vw: number; vh: number; title: string; sentBy: string; relation: string;
      hero: { top: number; bottom: number; width: number; height: number };
      submit: { top: number; bottom: number; left: number; right: number };
      senderPhotoVisibleAboveHero: boolean;
    }>(`(() => {
      const rect = (id) => { const r = document.getElementById(id).getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
      const hero = rect('share-waiting-photo');
      const sender = document.querySelector('img.share-photo');
      const senderRect = sender ? sender.getBoundingClientRect() : null;
      return {
        scrollY: window.scrollY,
        vw: window.innerWidth,
        vh: window.innerHeight,
        title: document.querySelector('h1')?.textContent?.trim() || '',
        sentBy: document.getElementById('share-sent-by')?.textContent?.trim() || '',
        relation: document.getElementById('share-helping-line')?.textContent?.trim() || '',
        hero,
        submit: rect('fund-submit'),
        senderPhotoVisibleAboveHero: Boolean(senderRect && senderRect.height > 0 && senderRect.top < hero.top),
      };
    })()`);
    assert.equal(firstScreen.vw, 390);
    assert.equal(firstScreen.vh, 844);
    assert.equal(firstScreen.scrollY, 0);
    assert.equal(firstScreen.title, "Help feed Tessa");
    assert.equal(firstScreen.sentBy, "Sent by Mochi's family");
    assert.equal(firstScreen.senderPhotoVisibleAboveHero, false, "Sender photo must not appear above Tessa");
    assert.ok(firstScreen.hero.height >= 180, `Tessa photo should be large, got ${firstScreen.hero.height}px`);
    assert.ok(firstScreen.hero.top >= 0 && firstScreen.hero.bottom <= 844, "Tessa photo must be in the first screen");
    assert.ok(
      firstScreen.submit.top >= 0 && firstScreen.submit.bottom <= 844 && firstScreen.submit.left >= 0 && firstScreen.submit.right <= 390,
      `Donate button must be fully inside the 390x844 viewport without scrolling: ${JSON.stringify(firstScreen.submit)}`,
    );
    if (process.env.FURFRAME_EVIDENCE_DIR) {
      const shot = await page.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
      const { writeFileSync, mkdirSync } = await import("node:fs");
      mkdirSync(process.env.FURFRAME_EVIDENCE_DIR, { recursive: true });
      writeFileSync(join(process.env.FURFRAME_EVIDENCE_DIR, "05-share-card-first-screen-390x844.png"), Buffer.from(shot.data, "base64"));
      writeFileSync(join(process.env.FURFRAME_EVIDENCE_DIR, "05-share-card-first-screen-390x844.json"), JSON.stringify(firstScreen, null, 2) + "\n");
    }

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

// ---------------------------------------------------------------------------
// Package A fixes after Codex review 8129821695 (issue #18)
// ---------------------------------------------------------------------------
import { stripTypeScriptTypes } from "node:module";
import { readFileSync } from "node:fs";
import { build as esbuildBuild } from "esbuild";
import { Readable } from "node:stream";

type FakeNode = {
  tag: string;
  attrs: Record<string, unknown>;
  children: (FakeNode | string)[];
  replaceChildren: (...next: (FakeNode | string)[]) => void;
  setAttribute: (k: string, v: string) => void;
  style: Record<string, string>;
};

function fakeEl(tag: string, attrs: Record<string, unknown> = {}, ...children: unknown[]): FakeNode {
  const node: FakeNode = {
    tag,
    attrs,
    children: children.filter((c) => c !== null && c !== undefined) as (FakeNode | string)[],
    replaceChildren(...next) {
      this.children = next;
    },
    setAttribute(k, v) {
      this.attrs[k] = v;
    },
    style: {},
  };
  return node;
}
function fakeText(n: FakeNode | string | null): string {
  if (n === null || n === undefined) return "";
  if (typeof n === "string") return n;
  return n.children.map(fakeText).join(" | ");
}
function fakeById(n: FakeNode | string | null, id: string): FakeNode | null {
  if (!n || typeof n !== "object") return null;
  if (n.attrs?.id === id) return n;
  for (const c of n.children) {
    const hit = fakeById(c, id);
    if (hit) return hit;
  }
  return null;
}
function fakeFind(n: FakeNode | string | null, pred: (x: FakeNode) => boolean, out: FakeNode[] = []): FakeNode[] {
  if (!n || typeof n !== "object") return out;
  if (pred(n)) out.push(n);
  for (const c of n.children) fakeFind(c, pred, out);
  return out;
}

async function renderShareWithFakeDom(card: Record<string, unknown>) {
  const source = readFileSync(join(process.cwd(), "src", "app.ts"), "utf8");
  const start = source.indexOf("  private async loadShare(");
  const end = source.indexOf("\n}\n\nfunction money(", start);
  assert.ok(start >= 0 && end > start, "loadShare method not found");
  const method = source.slice(start, end).replace("private async loadShare", "async loadShare");
  const code = stripTypeScriptTypes("class Harness {\n" + method + "\n}", { mode: "strip" });
  let mounts = 0;
  const Harness = new Function(
    "h",
    "fetch",
    "localCard",
    "localWaitingPetById",
    "isFairnessProtectedAge",
    "waitRateSentence",
    "waitRateShortSentence",
    "formatMoney",
    "DEFAULT_DAILY_COST_CENTS",
    "clearMoneyWidgets",
    "mountShareDonationForm",
    code + ";return Harness;",
  )(
    fakeEl,
    async () => ({ ok: true, json: async () => card }),
    () => null,
    () => null,
    () => false,
    () => "Fixed why-line for isolated presentation check.",
    () => "About 7 in 10 similar pets were still waiting after 100 days.",
    (cents: number) => "$" + (cents / 100).toFixed(cents % 100 === 0 ? 0 : 2),
    50,
    () => {},
    async () => {
      mounts += 1;
    },
  ) as new () => { loadShare: (id: string, host: FakeNode) => Promise<void> };
  const host = fakeEl("div");
  await new Harness().loadShare("synthetic-card", host);
  return { host, mounts };
}

function syntheticCard(story: string, funded: number) {
  return {
    pet_name: "Mochi",
    story,
    photo_jpeg: "data:image/jpeg;base64,AA==",
    waiting_pet: {
      id: "wait-tessa",
      name: "Tessa",
      species: 1,
      age_months: 36,
      rescue_id: "raintree",
      rescue_name: "Rain Tree Shelter (demo)",
      daily_cost_cents: 50,
      goal_cents: 1500,
      funded_cents: funded,
      p_wait_100: 0.8,
      photo_url: "/samples/tessa-mixed.jpg",
    },
  };
}

test("Share card copy: skipped card at $0 total shows the neutral 'met' sentence, not 'helping'", async () => {
  const { host, mounts } = await renderShareWithFakeDom(syntheticCard("Mochi met Tessa, who is still waiting.", 0));
  const text = fakeText(host);
  assert.equal(mounts, 1);
  assert.equal(fakeText(fakeById(host, "share-helping-line")), "Mochi met Tessa, who is still waiting.");
  assert.equal(text.includes("helping feed"), false, "Skipped card must not say 'helping feed': " + text);
});

test("Share card copy: skipped card while another card already funded $3 still shows the neutral 'met' sentence", async () => {
  const { host, mounts } = await renderShareWithFakeDom(syntheticCard("Mochi met Tessa, who is still waiting.", 300));
  const text = fakeText(host);
  assert.equal(mounts, 1);
  assert.equal(fakeText(fakeById(host, "share-helping-line")), "Mochi met Tessa, who is still waiting.");
  assert.equal(text.includes("helping feed"), false, "Skipped card must not borrow another gift's 'helping': " + text);
});

test("Share card copy: card with its own recorded gift shows 'Mochi is helping feed Tessa' once", async () => {
  const { host, mounts } = await renderShareWithFakeDom(syntheticCard("Mochi is helping feed Tessa.", 300));
  const text = fakeText(host);
  assert.equal(mounts, 1);
  assert.equal(fakeText(fakeById(host, "share-helping-line")), "Mochi is helping feed Tessa");
  assert.equal(text.split("helping feed").length - 1, 1, "Helping sentence should appear once: " + text);
});

test("Share card layout order: Tessa title and large photo first, sender condensed to 'Sent by Mochi's family'", async () => {
  const { host } = await renderShareWithFakeDom(syntheticCard("Mochi is helping feed Tessa.", 0));
  const order: string[] = [];
  const walk = (n: FakeNode | string) => {
    if (typeof n === "string") return;
    if (n.attrs?.id) order.push(String(n.attrs.id));
    n.children.forEach(walk);
  };
  walk(host);
  const idx = (id: string) => order.indexOf(id);
  assert.ok(idx("share-waiting-name") >= 0);
  assert.equal(fakeText(fakeById(host, "share-waiting-name")), "Help feed Tessa");
  assert.equal(fakeText(fakeById(host, "share-sent-by")), "Sent by Mochi's family");
  assert.ok(idx("share-waiting-name") < idx("share-waiting-photo"));
  assert.ok(idx("share-waiting-photo") < idx("share-progress"));
  assert.ok(idx("share-progress") < idx("share-donate-host"));
  const hero = fakeById(host, "share-waiting-photo");
  assert.equal(hero?.attrs.class, "share-hero-photo");
  const senderImgs = fakeFind(host, (n) => n.tag === "img" && n.attrs.class === "share-photo");
  assert.equal(senderImgs.length, 1);
  assert.ok(idx("share-donate-host") < order.length);
  const text = fakeText(host);
  assert.ok(text.includes("Demo assumption: $0.50/day"), "Cost must be labeled as a demo assumption: " + text);
  assert.equal(text.includes("Shared card"), false);
});

async function withDevApi<T>(fn: (api: {
  request: (path: string, body?: unknown) => Promise<{ status: number; body: any }>;
  ledger: () => any[];
}) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "furframe-dev-api-"));
  const previousCwd = process.cwd();
  const originalFetch = globalThis.fetch;
  const built = await esbuildBuild({
    entryPoints: [join(previousCwd, "server", "dev-api.ts")],
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    logLevel: "silent",
  });
  process.chdir(dir);
  try {
    const { devApi } = await import("data:text/javascript;base64," + Buffer.from(built.outputFiles[0].text).toString("base64"));
    let handler: any;
    devApi().configureServer({ middlewares: { use(fn: any) { handler = fn; } } });
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      assert.match(String(input), /^https:\/\/challenges\.cloudflare\.com\/turnstile\/v0\/siteverify$/);
      return Response.json({ success: true });
    }) as typeof fetch;
    const request = async (path: string, body?: unknown) => {
      const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []) as any;
      req.url = path;
      req.method = body ? "POST" : "GET";
      req.headers = { origin: "http://127.0.0.1:5183", host: "127.0.0.1:5183" };
      let result: any;
      const res = {
        statusCode: 200,
        setHeader() {},
        end(text: string) {
          result = { status: this.statusCode, body: JSON.parse(text) };
        },
      };
      await handler(req, res, () => {
        throw new Error("Unexpected next");
      });
      return result;
    };
    const ledger = () => JSON.parse(readFileSync(join(dir, ".dev-data", "ledger.json"), "utf8")).ledger as any[];
    const token = async () => {
      const t = await request("/api/form-token");
      const p = join(dir, ".dev-data", "ledger.json");
      const fixture = JSON.parse(readFileSync(p, "utf8"));
      fixture.tokens.find((x: any) => x.id === t.body.id).issuedAt -= 5000;
      const { writeFileSync } = await import("node:fs");
      writeFileSync(p, JSON.stringify(fixture));
      return t.body.id as string;
    };
    return await fn({ request: Object.assign(request, { token }), ledger });
  } finally {
    globalThis.fetch = originalFetch;
    process.chdir(previousCwd);
    rmSync(dir, { recursive: true, force: true });
  }
}

test("Dev API checkout: same idempotency key with a changed amount or pet returns 409; exact replay returns the old receipt", async () => {
  await withDevApi(async (api: any) => {
    const base = { rescueId: "raintree", petName: "Synthetic sender", displayName: "Synthetic contributor", waitingPetId: "wait-tessa", amountCents: 300, turnstileToken: "synthetic-ok" };
    const first = await api.request("/api/checkout", { ...base, formToken: await api.request.token(), idempotencyKey: "dev-identity-key" });
    assert.equal(first.status, 200);
    assert.equal(first.body.amountCents, 300);
    const replay = await api.request("/api/checkout", { ...base, formToken: "unused", idempotencyKey: "dev-identity-key" });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.id, first.body.id);
    const changedAmount = await api.request("/api/checkout", { ...base, amountCents: 500, formToken: "unused", idempotencyKey: "dev-identity-key" });
    assert.equal(changedAmount.status, 409, "Same key, $3 -> $5 must be 409");
    const changedPet = await api.request("/api/checkout", { ...base, waitingPetId: "wait-bruno", formToken: "unused", idempotencyKey: "dev-identity-key" });
    assert.equal(changedPet.status, 409, "Same key, Tessa -> Bruno must be 409");
    const rows = api.ledger().filter((r: any) => r.kind === "donation");
    assert.equal(rows.length, 1, "Mismatch must not write a ledger row");
    assert.equal(rows[0].requested_amount_cents, 300);
  });
});

test("Dev API checkout: capped gift replays on exact retry of the original requested amount, 409 for the capped amount", async () => {
  await withDevApi(async (api: any) => {
    const base = { rescueId: "raintree", petName: "Synthetic sender", displayName: "Synthetic contributor", turnstileToken: "synthetic-ok" };
    const seed = await api.request("/api/checkout", { ...base, waitingPetId: "wait-nori", amountCents: 1200, formToken: await api.request.token(), idempotencyKey: "dev-cap-seed" });
    assert.equal(seed.status, 200, JSON.stringify(seed.body));
    const capped = await api.request("/api/checkout", { ...base, waitingPetId: "wait-nori", amountCents: 500, formToken: await api.request.token(), idempotencyKey: "dev-cap-key" });
    assert.equal(capped.status, 200, JSON.stringify(capped.body));
    assert.equal(capped.body.amountCents, 300, "Gift should be capped to the remaining $3");
    const replay = await api.request("/api/checkout", { ...base, waitingPetId: "wait-nori", amountCents: 500, formToken: "unused", idempotencyKey: "dev-cap-key" });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.id, capped.body.id);
    assert.equal(replay.body.amountCents, 300);
    const cappedAmountRetry = await api.request("/api/checkout", { ...base, waitingPetId: "wait-nori", amountCents: 300, formToken: "unused", idempotencyKey: "dev-cap-key" });
    assert.equal(cappedAmountRetry.status, 409, "Retry with the capped amount is a different original request");
    const rows = api.ledger().filter((r: any) => r.kind === "donation");
    assert.equal(rows.length, 2);
  });
});
