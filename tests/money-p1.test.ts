/**
 * Claude final review of 554789c (issue #18 comment 8106591613).
 * P1: a gift that was recorded must never be reported as "could not record", and a card
 *     publish failure must offer a retry that only re-publishes the card.
 * Lost checkout response: say we are not sure, and do not invite an immediate re-gift.
 * Idempotency: /api/checkout returns the previous result for a key that was already recorded.
 * Form cleanup: no card number, expiry or CVC fields on the /card gift form.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import sharp from "sharp";

const CHROME = [process.env.CHROME_PATH, "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find(
  (p) => p && existsSync(p),
);
class Page {
  private id = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  listeners: ((msg: any) => void)[] = [];
  private ws: WebSocket;
  private constructor(ws: WebSocket) {
    this.ws = ws;
  }
  static async open(url: string): Promise<Page> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("CDP socket failed"));
    });
    const page = new Page(ws);
    ws.onmessage = (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && page.pending.has(msg.id)) {
        const p = page.pending.get(msg.id)!;
        page.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message));
        else p.resolve(msg.result);
      } else if (msg.method) {
        for (const listener of page.listeners) listener(msg);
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
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text + " " + (result.exceptionDetails.exception?.description ?? ""));
    return result.result.value as T;
  }
  async waitFor(expression: string, timeout = 60000): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      try {
        if (await this.eval(`Boolean(${expression})`)) return;
      } catch {
        /* navigation */
      }
      await sleep(120);
    }
    throw new Error(`Timed out waiting for: ${expression}`);
  }
  async click(selector: string) {
    const ok = await this.eval<boolean>(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.click();
      return true;
    })()`);
    assert.ok(ok, `No element matching ${selector}`);
  }
  async setFiles(selector: string, files: string[]) {
    const doc = await this.send("DOM.getDocument", { depth: -1 });
    const q = await this.send("DOM.querySelector", { nodeId: doc.root.nodeId, selector });
    assert.ok(q.nodeId, `File input not found: ${selector}`);
    await this.send("DOM.setFileInputFiles", { nodeId: q.nodeId, files });
  }
  text(selector: string) {
    return this.eval<string | null>(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`);
  }
  close() {
    this.ws.close();
  }
}

async function launchChrome(): Promise<{ proc: ChildProcess; port: number; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), "furframe-narrow-r2-chrome-"));
  const port = 9800 + Math.floor(Math.random() * 150);
  const proc = spawn(
    CHROME!,
    ["--headless=new", "--no-sandbox", "--disable-gpu", `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, "about:blank"],
    { stdio: "ignore" },
  );
  for (let i = 0; i < 80; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) return { proc, port, dir };
    } catch {
      /* starting */
    }
    await sleep(250);
  }
  proc.kill();
  throw new Error("Chrome did not start");
}

async function newPage(port: number): Promise<Page> {
  const res = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" });
  const target = (await res.json()) as { webSocketDebuggerUrl: string };
  const page = await Page.open(target.webSocketDebuggerUrl);
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  await page.send("DOM.enable");
  await page.send("Network.enable");
  await page.send("Network.setBypassServiceWorker", { bypass: true });
  await page.send("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    mobile: true,
  });
  return page;
}
const PORT = 4203;
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const skip = !CHROME
  ? "Chrome not found"
  : !existsSync(new URL("../dist/index.html", import.meta.url)) || !existsSync(new URL("../build/server.mjs", import.meta.url))
    ? "build missing: run npm run build"
    : false;

const RECORDED_NO_CARD = "Your demo gift was recorded. We could not publish the share card.";
const NOT_SURE = "We are not sure your demo gift was recorded.";

test("money P1: recorded gift with failed card publish, lost checkout response, idempotency key, form cleanup", { skip, timeout: 600000 }, async (t) => {
  const repoRoot = process.cwd();
  const srvDir = mkdtempSync(join(tmpdir(), "furframe-money-p1-srv-"));
  for (const name of ["dist", "migrations", "build", "node_modules"]) symlinkSync(join(repoRoot, name), join(srvDir, name));
  const photoA = join(srvDir, "photo-a.jpg");
  await sharp(join(repoRoot, "public/samples/labrador.jpg")).jpeg().toFile(photoA);

  let server = spawn(process.execPath, [join(srvDir, "build/server.mjs")], {
    cwd: srvDir,
    env: { ...process.env, PORT: String(PORT), HOST: "127.0.0.1" },
    stdio: "ignore",
  });
  const waitReady = async () => {
    for (let i = 0; i < 80; i++) {
      try {
        const r = await fetch(`${BASE}/api/health`);
        if (r.ok) return true;
      } catch {
        /* starting */
      }
      await sleep(200);
    }
    return false;
  };
  assert.ok(await waitReady(), "test server did not start");
  const chrome = await launchChrome();
  const page = await newPage(chrome.port);

  const resetServer = async () => {
    server.kill();
    await sleep(300);
    rmSync(join(srvDir, ".pglite"), { recursive: true, force: true });
    rmSync(join(srvDir, ".dev-data"), { recursive: true, force: true });
    server = spawn(process.execPath, [join(srvDir, "build/server.mjs")], {
      cwd: srvDir,
      env: { ...process.env, PORT: String(PORT), HOST: "127.0.0.1" },
      stdio: "ignore",
    });
    if (!(await waitReady())) throw new Error("test server did not restart");
  };

  const go = async (path: string) => {
    await page.send("Page.navigate", { url: BASE + path });
    await page.waitFor("document.readyState === 'complete' && document.querySelector('h1')");
  };

  const openCard = async () => {
    await go("/start");
    await page.eval(`(() => {
      const input = document.getElementById("start-pet-name");
      input.value = "Mochi";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await page.setFiles("#start-file-input", [photoA]);
    for (let attempt = 0; attempt < 4; attempt++) {
      await page.waitFor(
        "(!document.getElementById('start-continue')?.disabled && document.querySelectorAll('#start-grid .start-shot').length >= 1) || document.getElementById('start-retry') !== null",
        90000,
      );
      if (!(await page.eval<boolean>("document.getElementById('start-retry') !== null"))) break;
      await page.click("#start-retry");
      await sleep(300);
    }
    await page.click("#start-continue");
    await page.waitFor("location.pathname === '/card' && document.getElementById('card-canvas') && document.getElementById('fund-submit')");
  };

  // Records every checkout/card request body and can inject failures.
  const installFixtures = () =>
    page.eval(`(() => {
      if (!window.__p1Installed) {
        window.__p1Installed = true;
        const origFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input.url;
          const method = (init && init.method) || (typeof input === "object" && input.method) || "GET";
          const body = init && typeof init.body === "string" ? JSON.parse(init.body) : null;
          if (url.includes("/api/form-token") && method === "GET") {
            window.__tokenGets += 1;
            if (window.__failTokenAfterCheckout && window.__checkoutDone >= 1) throw new TypeError("fixture form-token network failure");
          }
          if (url.includes("/api/checkout") && method === "POST") {
            window.__checkouts.push(body);
            if (window.__checkoutMode === "lose-before") throw new TypeError("fixture checkout network failure");
            const res = await origFetch(input, init);
            window.__checkoutDone += 1;
            if (window.__checkoutMode === "lose-after") {
              await res.clone().text();
              throw new TypeError("fixture lost checkout response");
            }
            if (window.__checkoutMode === "bad-json") return new Response("<html>gateway</html>", { status: 502, headers: { "content-type": "text/html" } });
            return res;
          }
          if (url.includes("/api/cards") && method === "POST") {
            window.__cardPosts.push(body);
            if (window.__failCards > 0) {
              window.__failCards -= 1;
              throw new TypeError("fixture card network failure");
            }
          }
          return origFetch(input, init);
        };
      }
      window.__checkouts = [];
      window.__cardPosts = [];
      window.__checkoutDone = 0;
      window.__tokenGets = 0;
      window.__failCards = 0;
      window.__failTokenAfterCheckout = false;
      window.__checkoutMode = "";
    })()`);

  const impact = async () => (await (await fetch(`${BASE}/api/impact`)).json()) as { donationCount: number; donationCents: number; cards: number };
  const hostText = () => page.eval<string>("document.getElementById('card-form')?.innerText || ''");
  const settled = "document.getElementById('fund-sending') === null && (document.getElementById('fund-status') !== null || document.getElementById('fundraising-form') !== null)";

  const submitGift = async () => {
    await sleep(2100);
    await page.eval(`(() => { const box = document.getElementById("fund-human"); if (box && !box.checked) box.click(); })()`);
    await page.click("#fund-submit");
    await page.waitFor(settled, 30000);
    await sleep(300);
  };

  try {
    await t.test("form cleanup: no card number, expiry or CVC; one demo-payment line", async () => {
      await resetServer();
      await openCard();
      const info = await page.eval<any>(`(() => {
        const form = document.getElementById("fundraising-form");
        const labels = [...form.querySelectorAll("label, legend")].map((n) => (n.childNodes[0]?.textContent || n.textContent || "").trim());
        return {
          inputs: form.querySelectorAll("input").length,
          cardNumber: form.querySelectorAll("#fund-card-number, .card-number, .fake-card").length,
          text: form.innerText,
          labels,
          buttons: [...form.querySelectorAll("button")].map((b) => b.textContent.trim()),
          amount: form.querySelectorAll("input[name='fund-amt']").length,
          name: form.querySelector("#fund-who") !== null,
          human: form.querySelector("#fund-human") !== null,
          note: document.getElementById("demo-payment-note")?.textContent || "",
        };
      })()`);
      assert.equal(info.cardNumber, 0, "card number / fake card fieldset must be gone");
      assert.doesNotMatch(info.text, /Card number|Expiry|CVC|4242/);
      assert.equal(info.note, "Demo payment. No card needed. No money moves.");
      assert.equal((info.text.match(/Demo payment\. No card needed\. No money moves\./g) || []).length, 1);
      assert.equal(info.amount, 4, "amount presets stay");
      assert.equal(info.name, true, "optional name stays");
      assert.equal(info.human, true, "human-confirm checkbox stays");
      assert.equal(info.buttons.length, 2, "two buttons stay");
    });

    await t.test("P1: checkout recorded, card publish throws -> recorded receipt + card-only retry", async () => {
      await resetServer();
      await openCard();
      await installFixtures();
      await page.eval("window.__failCards = 1");
      await submitGift();
      const text = await hostText();
      assert.ok(text.includes(RECORDED_NO_CARD), `expected recorded receipt, got: ${text}`);
      assert.doesNotMatch(text, /We could not record your demo gift/);
      assert.equal(await page.eval<boolean>("document.getElementById('fund-submit') !== null"), false, "no re-gift button after a recorded gift");
      const retry = await page.eval<string | null>("document.getElementById('fund-retry-card')?.textContent ?? null");
      assert.equal(retry, "Try publishing again");
      let totals = await impact();
      assert.equal(totals.donationCount, 1);
      assert.equal(totals.cards, 0);
      // Progress on the waiting pet reflects the recorded gift.
      assert.match((await page.text("#waiting-pet-goal")) || "", /Funded so far: \$3\./);

      await page.click("#fund-retry-card");
      await page.waitFor("document.getElementById('fund-share-link') !== null", 30000);
      assert.equal(await page.eval<number>("window.__checkouts.length"), 1, "retry must not call checkout again");
      assert.equal(await page.eval<number>("window.__cardPosts.length"), 2);
      totals = await impact();
      assert.equal(totals.donationCount, 1, "retry must not record a second gift");
      assert.equal(totals.cards, 1);
      assert.ok((await hostText()).includes("Simulated receipt recorded."));
    });

    await t.test("P1: checkout recorded, second /api/form-token throws -> recorded receipt", async () => {
      await resetServer();
      await openCard();
      await installFixtures();
      await page.eval("window.__failTokenAfterCheckout = true");
      await submitGift();
      const text = await hostText();
      assert.ok(text.includes(RECORDED_NO_CARD), `expected recorded receipt, got: ${text}`);
      assert.equal((await impact()).donationCount, 1);
      assert.equal(await page.eval<string | null>("document.getElementById('fund-retry-card')?.textContent ?? null"), "Try publishing again");
    });

    await t.test("P1: checkout recorded, card publish returns HTTP 500 -> recorded receipt", async () => {
      await resetServer();
      await openCard();
      await installFixtures();
      await page.eval(`(() => { window.__failCards = 0; })()`);
      // Return 500 for the card POST once.
      await page.eval(`(() => {
        const inner = window.fetch;
        let left = 1;
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input.url;
          if (url.includes("/api/cards") && left > 0) { left -= 1; window.__cardPosts.push(null); return new Response(JSON.stringify({ ok: false, error: "x" }), { status: 500, headers: { "content-type": "application/json" } }); }
          return inner(input, init);
        };
      })()`);
      await submitGift();
      const text = await hostText();
      assert.ok(text.includes(RECORDED_NO_CARD), `expected recorded receipt, got: ${text}`);
    });

    await t.test("lost checkout response (server recorded, reply lost) -> not sure, no immediate re-gift", async () => {
      await resetServer();
      await openCard();
      await installFixtures();
      await page.eval("window.__checkoutMode = 'lose-after'");
      await submitGift();
      const text = await hostText();
      assert.ok(text.includes(NOT_SURE), `expected not-sure message, got: ${text}`);
      assert.doesNotMatch(text, /Try again/);
      assert.equal(await page.eval<boolean>("document.getElementById('fund-submit') !== null"), false, "must not invite re-gift");
      assert.equal(await page.eval<boolean>("document.getElementById('fundraising-form') !== null"), false);
      assert.equal((await impact()).donationCount, 1);
      assert.equal(await page.eval<number>("window.__cardPosts.length"), 0);
    });

    await t.test("checkout request fails before any reply -> not sure, no immediate re-gift", async () => {
      await resetServer();
      await openCard();
      await installFixtures();
      await page.eval("window.__checkoutMode = 'lose-before'");
      await submitGift();
      const text = await hostText();
      assert.ok(text.includes(NOT_SURE), `expected not-sure message, got: ${text}`);
      assert.equal(await page.eval<boolean>("document.getElementById('fund-submit') !== null"), false);
      assert.equal((await impact()).donationCount, 0);
    });

    await t.test("checkout sends the frozen idempotencyKey", async () => {
      await resetServer();
      await openCard();
      await installFixtures();
      await submitGift();
      await page.waitFor("document.getElementById('fund-share-link') !== null", 15000);
      const bodies = await page.eval<any[]>("window.__checkouts");
      assert.equal(bodies.length, 1);
      assert.match(String(bodies[0].idempotencyKey || ""), /^[0-9a-f-]{36}$/);
    });

    await t.test("definite checkout rejection still restores the form with the old error", async () => {
      await resetServer();
      await openCard();
      await installFixtures();
      await page.eval(`(() => {
        const inner = window.fetch;
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input.url;
          if (url.includes("/api/checkout")) return new Response(JSON.stringify({ ok: false, error: "rejected" }), { status: 400, headers: { "content-type": "application/json" } });
          return inner(input, init);
        };
      })()`);
      await submitGift();
      await page.waitFor("document.getElementById('fundraising-form') !== null", 10000);
      assert.match((await page.text("#fund-status")) || "", /We could not record your demo gift/);
    });
  } finally {
    page.close();
    chrome.proc.kill();
    server.kill();
    await sleep(400);
    try {
      rmSync(chrome.dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
      rmSync(srvDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
    } catch {
      /* leftover */
    }
  }
});

test("server: /api/checkout returns the previous result for an idempotency key already recorded", { timeout: 60000 }, async () => {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const { handleApi } = await import("../server/api.ts");
  const { LOCAL_BOT_TOKEN } = await import("../shared/bot.ts");
  const origCwd = process.cwd();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "furframe-idem-test-"));
  await fs.symlink(path.join(origCwd, "migrations"), path.join(tmpDir, "migrations"));
  process.chdir(tmpDir);
  const headers = (ip: string) => ({ origin: "http://127.0.0.1:4173", host: "127.0.0.1:4173", "content-type": "application/json", "x-real-ip": ip });
  const getToken = async (ip: string) => {
    const res = await handleApi(new Request("http://127.0.0.1:4173/api/form-token", { headers: headers(ip) }));
    return ((await res.json()) as { id: string }).id;
  };
  const checkout = async (ip: string, key: string | undefined, amountCents = 300, pet = "wait-bruno") => {
    const formToken = await getToken(ip);
    await new Promise((r) => setTimeout(r, 2100));
    const res = await handleApi(
      new Request("http://127.0.0.1:4173/api/checkout", {
        method: "POST",
        headers: headers(ip),
        body: JSON.stringify({ rescueId: "raintree", petName: "Mochi", waitingPetId: pet, amountCents, turnstileToken: LOCAL_BOT_TOKEN, formToken, idempotencyKey: key }),
      }),
    );
    return { status: res.status, body: (await res.json()) as any };
  };
  const funded = async (pet: string) => {
    const res = await handleApi(new Request("http://127.0.0.1:4173/api/waiting-pets"));
    const body = (await res.json()) as { pets: { id: string; fundedCents: number }[] };
    return body.pets.find((p) => p.id === pet)!.fundedCents;
  };
  try {
    const key = "11111111-2222-4333-8444-555555555555";
    const first = await checkout("10.1.0.1", key);
    assert.equal(first.status, 200);
    assert.equal(first.body.ok, true);
    assert.equal(await funded("wait-bruno"), 300);

    const again = await checkout("10.1.0.1", key);
    assert.equal(again.status, 200);
    assert.equal(again.body.id, first.body.id, "same key must return the previous ledger id");
    assert.equal(again.body.fundedCents, first.body.fundedCents);
    assert.equal(again.body.replayed, true);
    assert.equal(await funded("wait-bruno"), 300, "same key must not add a second gift");

    // A different key still records a new gift.
    const other = await checkout("10.1.0.2", "99999999-2222-4333-8444-555555555555", 500);
    assert.equal(other.body.ok, true);
    assert.notEqual(other.body.id, first.body.id);
    assert.equal(await funded("wait-bruno"), 800);

    // Concurrent repeats of one new key record exactly once.
    const ckey = "aaaaaaaa-2222-4333-8444-555555555555";
    const [a, b] = await Promise.all([checkout("10.1.0.3", ckey, 300, "wait-tessa"), checkout("10.1.0.3", ckey, 300, "wait-tessa")]);
    assert.equal(a.body.ok, true);
    assert.equal(b.body.ok, true);
    assert.equal(a.body.id, b.body.id);
    assert.equal(await funded("wait-tessa"), 300);
  } finally {
    process.chdir(origCwd);
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
});
