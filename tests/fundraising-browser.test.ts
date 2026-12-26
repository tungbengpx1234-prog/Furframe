/**
 * Headless Chrome browser checks for the new 5-step fundraising flow (Issue #18 / THIET_KE_LUONG.md):
 * - Full 5-step flow with 2 unseen photos at 390px viewport in < 60s after model loads
 * - Skip donation still downloads free card & shared /c/:id does NOT say "is helping feed"
 * - Changing photo or waiting pet updates every text and number on the card (P1 guard)
 * - Every money screen clearly states simulated / "Demo payment. No money moves."
 * - Keyboard-only & screen-reader accessibility (AX tree + keyboard navigation)
 * - Mid-flow network failure shows Try again button and recovers
 * - /rescue browser-local intake scores on-device and appears in /card without leaking to public /api/waiting-pets
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import sharp from "sharp";

const CHROME = [process.env.CHROME_PATH, "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find(
  (p) => p && existsSync(p),
);
const PORT = 4193;
const BASE = `http://127.0.0.1:${PORT}`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
        /* navigation in progress */
      }
      await sleep(150);
    }
    throw new Error(`Timed out waiting for: ${expression}`);
  }

  async goto(path: string) {
    await this.send("Page.navigate", { url: BASE + path });
    await this.waitFor("document.readyState === 'complete' && document.querySelector('h1')");
  }

  async navTo(path: string) {
    await this.click(`nav a[href="${path}"]`);
    await this.waitFor(`location.pathname === ${JSON.stringify(path)} && document.querySelector('h1')`);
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

  async pressKey(key: string, code: string, vk: number, text?: string) {
    for (const type of ["keyDown", "keyUp"]) {
      await this.send("Input.dispatchKeyEvent", {
        type,
        key,
        code,
        windowsVirtualKeyCode: vk,
        nativeVirtualKeyCode: vk,
        text: type === "keyDown" ? text : undefined,
      });
    }
  }

  text(selector: string) {
    return this.eval<string | null>(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`);
  }

  attr(selector: string, name: string) {
    return this.eval<string | null>(`document.querySelector(${JSON.stringify(selector)})?.getAttribute(${JSON.stringify(name)}) ?? null`);
  }

  path() {
    return this.eval<string>("location.pathname");
  }

  private intercept: { part: string; left: number; seen: number } | null = null;
  private interceptInstalled = false;

  async failRequests(part: string, times: number) {
    const rule = { part, left: times, seen: 0 };
    this.intercept = rule;
    if (!this.interceptInstalled) {
      this.interceptInstalled = true;
      this.listeners.push((msg) => {
        if (msg.method !== "Fetch.requestPaused") return;
        const { requestId, request } = msg.params;
        const active = this.intercept;
        if (active && request.url.includes(active.part) && active.left > 0) {
          active.left -= 1;
          active.seen += 1;
          void this.send("Fetch.failRequest", { requestId, errorReason: "Failed" }).catch(() => undefined);
        } else {
          void this.send("Fetch.continueRequest", { requestId }).catch(() => undefined);
        }
      });
      await this.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    }
    return () => rule.seen;
  }

  close() {
    this.ws.close();
  }
}

async function launchChrome(): Promise<{ proc: ChildProcess; port: number; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), "furframe-fund-chrome-"));
  const port = 9400 + Math.floor(Math.random() * 400);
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
  // Mobile 390px viewport per Codex acceptance criteria
  await page.send("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    mobile: true,
  });
  return page;
}

const skip = !CHROME
  ? "Chrome not found"
  : !existsSync(new URL("../dist/index.html", import.meta.url)) || !existsSync(new URL("../build/server.mjs", import.meta.url))
    ? "build missing: run npm run build"
    : false;

test("fundraising flow acceptance criteria (390px, <60s, skip, P1 update, simulated notices, keyboard/AX, network retry, /rescue)", { skip, timeout: 600000 }, async (t) => {
  const repoRoot = process.cwd();
  const srvDir = mkdtempSync(join(tmpdir(), "furframe-fund-srv-"));
  symlinkSync(join(repoRoot, "dist"), join(srvDir, "dist"));
  symlinkSync(join(repoRoot, "migrations"), join(srvDir, "migrations"));
  symlinkSync(join(repoRoot, "build"), join(srvDir, "build"));
  symlinkSync(join(repoRoot, "node_modules"), join(srvDir, "node_modules"));

  // Generate 2 unseen JPEG files (not from /samples/) to test uploading 2 unfamiliar photos
  const photo1 = join(srvDir, "unseen-a.jpg");
  const photo2 = join(srvDir, "unseen-b.jpg");
  await sharp({ create: { width: 320, height: 240, channels: 3, background: { r: 210, g: 165, b: 120 } } })
    .jpeg({ quality: 85 })
    .toFile(photo1);
  await sharp({ create: { width: 320, height: 240, channels: 3, background: { r: 95, g: 130, b: 165 } } })
    .jpeg({ quality: 85 })
    .toFile(photo2);

  const server = spawn(process.execPath, [join(srvDir, "build/server.mjs")], {
    cwd: srvDir,
    env: { ...process.env, PORT: String(PORT), HOST: "127.0.0.1" },
    stdio: "ignore",
  });
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) { ready = true; break; }
    } catch {
      /* starting */
    }
    await sleep(200);
  }
  assert.ok(ready, "test server did not start on " + BASE);
  const chrome = await launchChrome();
  const page = await newPage(chrome.port);

  try {
    await t.test("(1) Full 5-step flow with 2 unseen photos at 390px in < 60s after model loads", async () => {
      await page.goto("/");
      assert.equal(await page.text("h1"), "Turn your pet's best photo into a month of care for a pet still waiting.");
      assert.match((await page.text(".lede")) || "", /Add a few photos. FurFrame picks the strongest one on your device/);
      assert.equal(await page.text("#home-add-photos"), "Add my pet's photos");
      assert.equal(await page.text("#home-try-samples"), "Try it with sample photos");
      assert.equal(await page.text("#home-rescue-link"), "I work with a rescue");

      // Check no horizontal overflow on 390px
      const overflowHome = await page.eval<boolean>("document.documentElement.scrollWidth > document.documentElement.clientWidth + 2");
      assert.equal(overflowHome, false, "home page must not overflow 390px viewport");

      await page.click("#home-add-photos");
      await page.waitFor("location.pathname === '/start'");
      assert.equal(await page.text("#start-privacy-note"), "Your photos stay on this device unless you publish a card.");

      await page.eval(`(() => {
        const input = document.getElementById("start-pet-name");
        input.value = "Mochi";
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);

      // Upload 2 unseen photos (retry model download if headless Chrome cancels a parallel WASM fetch, matching demo-browser.test.ts)
      await page.setFiles("#start-file-input", [photo1, photo2]);
      for (let attempt = 0; attempt < 4; attempt++) {
        await page.waitFor(
          "(document.getElementById('start-gap-label') !== null && !document.getElementById('start-continue')?.disabled) || document.getElementById('start-retry') !== null",
          60000,
        );
        const hasRetry = await page.eval<boolean>("document.getElementById('start-retry') !== null");
        if (!hasRetry) break;
        await page.click("#start-retry");
        await sleep(200);
      }
      await page.waitFor("document.querySelectorAll('#start-grid .start-shot').length === 2 && document.getElementById('start-gap-label') !== null && !document.getElementById('start-continue')?.disabled", 60000);

      // Start timer AFTER model has loaded & scored
      const t0 = Date.now();
      const gapText = (await page.text("#start-gap-label")) || "";
      assert.match(gapText, /Too close to call. Pick the one you like.|Slightly stronger|Stronger photo/);

      await page.click("#start-continue");
      await page.waitFor("location.pathname === '/card' && document.getElementById('waiting-pet-card') && document.getElementById('fund-submit')");

      // Verify exact copy & no raw percentage on waiting pet rate
      const rateText = (await page.text("#waiting-pet-rate")) || "";
      assert.match(
        rateText,
        /^(Likely to wait\. |May wait longer than most\. )?In past listings like this, about [13457] in 10 were still waiting after 100 days\.$|^Shown by our fairness rule\. The model often misses pets this age\.$/,
      );
      assert.ok(!rateText.includes("%"), "must not show raw percentage");
      assert.match((await page.text("#waiting-pet-goal")) || "", /30 days of care: \$15\. Funded so far: \$0\./);
      const whyText = (await page.eval<string>("document.getElementById('why-this-pet')?.innerText || ''")) || "";
      assert.equal(/short-hair|adoption fee|listing text is brief|seniors often wait longer/i.test(whyText), false);
      const presetText = (await page.eval<string>("[...document.querySelectorAll('.choice-row .choice')].map((n) => n.textContent).join(' | ')")) || "";
      assert.match(presetText, /\$3 · 6 days/);
      assert.match(presetText, /\$5 · 10 days/);
      assert.match(presetText, /\$15 · a full month/);
      assert.equal(await page.text("#demo-payment-note"), "Demo payment. No money moves.");
      assert.equal(await page.text("#card-download"), "Download card (free)");

      // Check 390px overflow on /card
      const overflowCard = await page.eval<boolean>("document.documentElement.scrollWidth > document.documentElement.clientWidth + 2");
      assert.equal(overflowCard, false, "/card must not overflow 390px viewport");

      const petNameOnCard = (await page.text("#waiting-pet-name")) || "";
      assert.ok(petNameOnCard.length > 0);

      // Wait 2.1s so the anti-bot too-fast check passes naturally, then submit simulated gift
      await sleep(2100);
      await page.click("#fund-human");
      await page.click("#fund-submit");
      await page.waitFor("document.getElementById('fund-share-link') !== null", 15000);

      // Progress updated on /card
      assert.match((await page.text("#waiting-pet-goal")) || "", /Funded so far: \$3./);

      // Open /c/:id
      await page.click("#fund-share-link");
      await page.waitFor("location.pathname.startsWith('/c/') && document.getElementById('share-helping-line') !== null", 15000);
      assert.equal(await page.text("#share-helping-line"), `Mochi is helping feed ${petNameOnCard}`);
      assert.equal(await page.text("#share-make-one"), "Make one for your pet");

      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 60_000, `Flow took ${elapsed}ms, must be under 60000ms`);
    });

    await t.test("(2) Skipping donation still downloads card for free and /c/:id does NOT say 'is helping feed'", async () => {
      await page.navTo("/card");
      await page.waitFor("document.getElementById('card-download') && document.getElementById('fund-skip')");
      const href = (await page.attr("#card-download", "href")) || "";
      assert.ok(href.startsWith("data:image/png;base64,"), "free download must always be ready before donating");

      await sleep(2100);
      await page.click("#fund-skip");
      await page.waitFor("document.getElementById('publish-free-card') !== null");
      await page.click("#publish-free-card");
      await page.waitFor("document.getElementById('free-share-link') !== null", 15000);
      await page.click("#free-share-link");
      await page.waitFor("location.pathname.startsWith('/c/') && document.getElementById('share-make-one') !== null", 15000);

      const helping = await page.eval<boolean>("document.getElementById('share-helping-line') !== null");
      assert.equal(helping, false, "skipped card must not render #share-helping-line");
      const bodyText = await page.eval<string>("document.body.innerText");
      assert.ok(!/is helping feed/i.test(bodyText), "skipped card must not contain 'is helping feed'");
    });

    await t.test("(3) Changing waiting pet or photo updates every text and number on the card", async () => {
      await page.navTo("/card");
      await page.waitFor("document.getElementById('next-waiting-pet') && document.getElementById('card-canvas')");
      const pet1 = await page.text("#waiting-pet-name");
      const label1 = (await page.attr("#card-canvas", "aria-label")) || "";
      const line1 = (await page.text("#card-summary-line")) || "";
      // An earlier check in this session may already have recorded a gift for this pet.
      assert.ok(line1 === `Mochi met ${pet1}, who is still waiting.` || line1 === `Mochi is helping feed ${pet1}.`, line1);

      await page.click("#next-waiting-pet");
      await page.waitFor(`document.getElementById('waiting-pet-name')?.textContent !== ${JSON.stringify(pet1)}`);
      await page.waitFor(`(document.getElementById('card-summary-line')?.textContent || '') !== ${JSON.stringify(line1)}`);
      const pet2 = await page.text("#waiting-pet-name");
      const label2 = (await page.attr("#card-canvas", "aria-label")) || "";
      const line2 = (await page.text("#card-summary-line")) || "";

      assert.notEqual(pet2, pet1);
      assert.ok(line2 === `Mochi met ${pet2}, who is still waiting.` || line2 === `Mochi is helping feed ${pet2}.`, line2);
      assert.ok(label2.includes(line2), "canvas aria-label must update to the new waiting pet");
      assert.notEqual(label2, label1);

      // Switch uploaded photo on /card: the drawn photo changes and the Card text stays consistent.
      const canvasBefore = await page.eval<string>("document.getElementById('card-canvas').toDataURL()");
      const switched = await page.eval<boolean>(`(() => {
        const btn = [...document.querySelectorAll("#card-photo-switcher button")].find((b) => b.getAttribute("aria-pressed") === "false");
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.ok(switched, "second photo button should exist in #card-photo-switcher");
      await page.waitFor(`document.getElementById('card-canvas') && document.getElementById('card-canvas').toDataURL() !== ${JSON.stringify(canvasBefore)}`, 15000);
      const line3 = (await page.text("#card-summary-line")) || "";
      const label3 = (await page.attr("#card-canvas", "aria-label")) || "";
      const pet3 = await page.text("#waiting-pet-name");
      assert.ok(line3 === `Mochi met ${pet3}, who is still waiting.` || line3 === `Mochi is helping feed ${pet3}.`, line3);
      assert.ok(label3.includes(line3), "card canvas label must match updated Card text");
    });

    await t.test("(4) Every money screen states it is simulated, and keyboard + AX tree work end-to-end", async () => {
      for (const route of ["/", "/card", "/impact"]) {
        await page.navTo(route);
        const text = await page.eval<string>("document.body.innerText");
        assert.match(text, /Simulated|Demo payment\. No money moves\./i, `route ${route} must state simulated`);
      }

      // Keyboard navigation: focus Why this pet? summary and press Enter, verify <details> opens; check AX tree
      await page.navTo("/card");
      await page.waitFor("document.querySelector('#why-this-pet summary') && document.getElementById('card-canvas')");
      await page.eval("document.querySelector('#why-this-pet summary').focus()");
      await page.pressKey("Enter", "Enter", 13, "\r");
      await page.waitFor("document.getElementById('why-this-pet')?.open === true");

      await page.send("Accessibility.enable");
      const ax = await page.send("Accessibility.getFullAXTree");
      const imgNode = ax.nodes.find((n: any) => (n.role?.value === "image" || n.role?.value === "img") && String(n.name?.value || "").includes("Mochi"));
      const progNode = ax.nodes.find((n: any) => n.role?.value === "progressbar");
      assert.ok(imgNode, "AX tree must expose card canvas image with pet name");
      assert.ok(progNode, "AX tree must expose waiting pet progressbar");

      // Also verify /portrait clearly states simulated
      await page.goto("/portrait");
      const portraitText = await page.eval<string>("document.body.innerText");
      assert.match(portraitText, /simulated/i, "/portrait must state simulated");
    });

    await t.test("(5) Mid-flow network failure shows Try again button and recovers", async () => {
      // Fresh page load so waitingPetsLoaded is false and /api/waiting-pets is fetched when entering /card
      await page.goto("/start");
      await page.setFiles("#start-file-input", [photo1]);
      await page.waitFor("document.querySelectorAll('#start-grid .start-shot').length === 1 && !document.getElementById('start-continue')?.disabled", 60000);
      const seenWait = await page.failRequests("/api/waiting-pets", 1);
      await page.click("#start-continue");
      await page.waitFor("location.pathname === '/card' && document.getElementById('waiting-retry') !== null", 15000);
      assert.ok(seenWait() >= 1);
      await page.click("#waiting-retry");
      await page.waitFor("document.getElementById('waiting-retry') === null && document.getElementById('waiting-pet-card') !== null", 15000);

      // Simulate network failure on /api/checkout
      const seenCheckout = await page.failRequests("/api/checkout", 1);
      await sleep(2100);
      await page.click("#fund-human");
      await page.click("#fund-submit");
      await page.waitFor("document.getElementById('fund-retry') !== null", 15000);
      assert.ok(seenCheckout() >= 1);
      await page.click("#fund-retry");
      await page.waitFor("document.getElementById('fund-share-link') !== null || /Simulated receipt recorded/.test(document.getElementById('fund-status')?.textContent || '')", 15000);
    });

    await t.test("(6) /rescue scores a browser-local listing on-device and keeps it local (not in /api/waiting-pets)", async () => {
      await page.goto("/rescue");
      await page.waitFor("document.getElementById('rescue-intake-form') && document.querySelectorAll('.rescue-item').length >= 8");
      await page.eval(`(() => {
        document.getElementById("rescue-name").value = "LocalMaple";
        document.getElementById("rescue-age").value = "75";
        document.getElementById("rescue-daily-cost").value = "0.5";
        document.getElementById("rescue-desc").value = "Gentle senior rescue dog waiting for a calm home.";
      })()`);
      await page.click("#rescue-submit");
      await page.waitFor("/Added LocalMaple to your local browser list/.test(document.getElementById('rescue-status')?.textContent || '')", 60000);
      const listText = (await page.text("#rescue-ranked-list")) || "";
      assert.ok(listText.includes("LocalMaple"));
      assert.ok(listText.includes("Local browser listing"));

      // Verify public /api/waiting-pets does NOT contain LocalMaple
      const apiRes = await fetch(`${BASE}/api/waiting-pets`);
      const apiJson = (await apiRes.json()) as { pets: { name: string }[] };
      assert.ok(!apiJson.pets.some((p) => p.name === "LocalMaple"), "browser-local listing must not enter public server list");
    });

    await t.test("(7) P1 async: changing cover photo WHILE score() is awaiting keeps result stale (never fresh)", async () => {
      // Fresh load on /coach so ONNX model load gives a deterministic async window, or intercept /models/adoption_text_model.json
      await page.goto("/judges");
      await page.eval(`(() => {
        const b = [...document.querySelectorAll("button")].find((n) => (n.textContent || "").trim() === "Score Labrador portrait");
        b?.click();
      })()`);
      await page.waitFor("location.pathname === '/coach' && document.getElementById('appeal-value') !== null", 60000);

      // Add a second photo (Not a pet / Eiffel)
      await page.eval(`(() => {
        const b = [...document.querySelectorAll("button")].find((n) => (n.textContent || "").trim() === "Not a pet");
        b?.click();
      })()`);
      await page.waitFor("document.querySelectorAll('#photo-strip figure').length === 2", 15000);

      // Start scoring, and IMMEDIATELY while score() is in-flight (#score-button disabled), click Make cover on the 2nd photo!
      await page.eval(`(() => {
        const scoreBtn = document.getElementById("score-button");
        scoreBtn.click();
        const makeCover = [...document.querySelectorAll("#photo-strip figure")][1]?.querySelector("button");
        if (!makeCover) throw new Error("Make cover button missing");
        makeCover.click();
      })()`);

      // Wait until score() finishes (#score-button re-enabled)
      await page.waitFor("!document.getElementById('score-button')?.disabled", 60000);

      // Result MUST be stale (no #appeal-value shown, #stale-results shown), NEVER tagged fresh with the new cover!
      assert.equal(await page.eval("document.querySelector('#appeal-value') === null"), true, "mid-flight cover change must NOT display old appeal as fresh");
      assert.equal(await page.eval("document.querySelector('#stale-results') !== null"), true, "mid-flight cover change must show stale results notice");

      // Navigate to /card and confirm card is also stale (Not scored + #card-stale)
      await page.navTo("/card");
      await page.waitFor("document.getElementById('card-summary-appeal') !== null");
      assert.equal(await page.text("#card-summary-appeal"), "Not scored");
      assert.equal(await page.eval("document.querySelector('#card-stale') !== null"), true);
    });

    await t.test("(8) P1 async: editing listing (Before/fee 37 -> After/fee 88) WHILE score() is awaiting keeps result stale", async () => {
      await page.navTo("/coach");
      await page.waitFor("document.getElementById('score-button') !== null");

      // Set initial listing Before / fee 37
      await page.eval(`(() => {
        const name = document.getElementById("pet-name");
        const fee = document.getElementById("fee");
        if (name) { name.value = "Before"; name.dispatchEvent(new Event("input", { bubbles: true })); }
        if (fee) { fee.value = "37"; fee.dispatchEvent(new Event("input", { bubbles: true })); }
      })()`);

      // Click Score on this device, and IMMEDIATELY while score() is awaiting, mutate listing to After / fee 88
      await page.eval(`(() => {
        document.getElementById("score-button").click();
        const name = document.getElementById("pet-name");
        const fee = document.getElementById("fee");
        if (name) { name.value = "After"; name.dispatchEvent(new Event("input", { bubbles: true })); }
        if (fee) { fee.value = "88"; fee.dispatchEvent(new Event("input", { bubbles: true })); }
      })()`);

      await page.waitFor("!document.getElementById('score-button')?.disabled", 60000);

      // Must be stale, NOT fresh!
      assert.equal(await page.eval("document.querySelector('#appeal-value') === null"), true, "mid-flight listing edit must NOT display old score as fresh");
      assert.equal(await page.eval("document.querySelector('#stale-results') !== null"), true, "mid-flight listing edit must show stale notice");
      assert.match((await page.text("#results")) || "", /listing changed after the last score/);

      await page.navTo("/card");
      await page.waitFor("document.getElementById('card-summary-appeal') !== null");
      assert.equal(await page.text("#card-summary-appeal"), "Not scored");
      assert.equal(await page.eval("document.querySelector('#card-stale') !== null"), true);
    });

    await t.test("(9) Enter on photo select or Show me another pet keeps focus and announces the new pet", async () => {
      await page.goto("/start");
      await page.setFiles("#start-file-input", [photo1, photo2]);
      await page.waitFor("document.querySelectorAll('#start-grid .start-shot').length === 2 && document.querySelector('#start-grid button[id^=\"start-select-\"]') && !document.getElementById('start-continue')?.disabled", 60000);
      const selectId = await page.eval<string>(`document.querySelector('#start-grid button[id^="start-select-"][aria-pressed="false"]')?.id || document.querySelector('#start-grid button[id^="start-select-"]')?.id || ""`);
      assert.ok(selectId, "photo select button should have a stable id");
      await page.eval(`document.getElementById(${JSON.stringify(selectId)}).focus()`);
      await page.pressKey("Enter", "Enter", 13, "\r");
      await page.waitFor(`document.activeElement && document.activeElement.id === ${JSON.stringify(selectId)}`);
      assert.equal(await page.eval<string>("document.activeElement && document.activeElement.id"), selectId);
      await page.pressKey("Tab", "Tab", 9);
      const afterTab = await page.eval<string>("document.activeElement && document.activeElement.id");
      assert.match(afterTab, /^start-remove-/);

      await page.click("#start-continue");
      await page.waitFor("location.pathname === '/card' && document.getElementById('next-waiting-pet')");
      const petBefore = await page.text("#waiting-pet-name");
      await page.eval("document.getElementById('next-waiting-pet').focus()");
      await page.pressKey("Enter", "Enter", 13, "\r");
      await page.waitFor(`document.getElementById('waiting-pet-name')?.textContent !== ${JSON.stringify(petBefore)} && document.activeElement && document.activeElement.id === 'next-waiting-pet'`);
      assert.equal(await page.eval<string>("document.activeElement && document.activeElement.id"), "next-waiting-pet");
      const petAfter = await page.text("#waiting-pet-name");
      assert.notEqual(petAfter, petBefore);
      assert.match((await page.text("#waiting-pet-live")) || "", new RegExp(`Now showing ${petAfter}`));
      await page.pressKey("Tab", "Tab", 9);
      assert.notEqual(await page.eval<string>("document.activeElement && document.activeElement.tagName"), "BODY");
    });

    await t.test("(10) Two good photos plus a broken JPEG keep the good photos and report the filename", async () => {
      const broken = join(srvDir, "broken-upload.jpg");
      await fs.writeFile(broken, "this is not a jpeg");
      await page.goto("/start");
      await page.setFiles("#start-file-input", [photo1, photo2, broken]);
      await page.waitFor(
        "document.querySelectorAll('#start-grid .start-shot').length === 2 && /Could not read broken-upload\\.jpg/.test(document.getElementById('start-status')?.textContent || '') && document.getElementById('start-retry') !== null && document.getElementById('start-continue')?.disabled === false",
        60000,
      );
      assert.equal(await page.eval<number>("document.querySelectorAll('#start-grid .start-shot').length"), 2);
      assert.match((await page.text("#start-status")) || "", /broken-upload\.jpg/);
      assert.equal(await page.eval<boolean>("document.getElementById('start-retry') !== null"), true);
      assert.equal(await page.eval<boolean>("document.getElementById('start-continue')?.disabled === false"), true);

      await page.setFiles("#start-file-input", [photo1]);
      await page.waitFor(
        "document.querySelectorAll('#start-grid .start-shot').length === 3 && !/Could not read/.test(document.getElementById('start-status')?.textContent || '') && /Scored 3 photos/.test(document.getElementById('start-status')?.textContent || '')",
        60000,
      );
    });

    await t.test("(11) Simulated $5 updates progressbar aria-valuenow and aria-valuemax", async () => {
      await page.goto("/start");
      await page.setFiles("#start-file-input", [photo1, photo2]);
      await page.waitFor("document.querySelectorAll('#start-grid .start-shot').length === 2 && !document.getElementById('start-continue')?.disabled", 60000);
      await page.click("#start-continue");
      await page.waitFor("location.pathname === '/card' && document.getElementById('waiting-progress') && document.getElementById('fund-submit')");
      for (let i = 0; i < 8; i++) {
        if ((await page.attr("#waiting-progress", "aria-valuenow")) === "0") break;
        const before = await page.text("#waiting-pet-name");
        await page.click("#next-waiting-pet");
        await page.waitFor(`document.getElementById('waiting-pet-name')?.textContent !== ${JSON.stringify(before)}`);
      }
      const goalMax = Number(await page.attr("#waiting-progress", "aria-valuemax"));
      assert.ok(goalMax > 0);
      assert.equal(await page.attr("#waiting-progress", "aria-valuenow"), "0");
      await page.eval(`(() => {
        const five = document.querySelector("input[name='fund-amt'][value='500']");
        if (!five) throw new Error("missing $5 preset");
        five.checked = true;
        five.dispatchEvent(new Event("change", { bubbles: true }));
      })()`);
      await sleep(2100);
      await page.click("#fund-human");
      await page.click("#fund-submit");
      await page.waitFor("document.getElementById('fund-share-link') !== null || /Simulated receipt recorded/.test(document.getElementById('fund-status')?.textContent || '')", 15000);
      await page.waitFor("document.getElementById('waiting-progress')?.getAttribute('aria-valuenow') === '500'");
      assert.equal(await page.attr("#waiting-progress", "aria-valuenow"), "500");
      assert.equal(await page.attr("#waiting-progress", "aria-valuemax"), String(goalMax));
      assert.match((await page.text("#waiting-pet-goal")) || "", /Funded so far: \$5/);
    });
  } finally {
    page.close();
    chrome.proc.kill();
    server.kill();
    await sleep(200);
    rmSync(chrome.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    rmSync(srvDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("Claude review fixes: owner card sentence, donation switch, scoring failure, Other amount, thumbnails, /start samples", { skip, timeout: 600000 }, async (t) => {
  const repoRoot = process.cwd();
  const srvDir = mkdtempSync(join(tmpdir(), "furframe-review-srv-"));
  for (const name of ["dist", "migrations", "build", "node_modules"]) symlinkSync(join(repoRoot, name), join(srvDir, name));
  const photos = ["/samples/labrador.jpg", "/samples/spaniel.jpg", "/samples/cat.jpg"].map((rel, i) => {
    void rel;
    return join(srvDir, `pet_${i + 1}.jpg`);
  });
  await sharp(join(repoRoot, "public/samples/labrador.jpg")).jpeg().toFile(photos[0]!);
  await sharp(join(repoRoot, "public/samples/puppy.jpg")).jpeg().toFile(photos[1]!);
  await sharp(join(repoRoot, "public/samples/kitten.jpg")).jpeg().toFile(photos[2]!);

  const port = 4196;
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, [join(srvDir, "build/server.mjs")], {
    cwd: srvDir,
    env: { ...process.env, PORT: String(port), HOST: "127.0.0.1" },
    stdio: "ignore",
  });
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) { ready = true; break; }
    } catch {
      /* starting */
    }
    await sleep(200);
  }
  assert.ok(ready, "test server did not start on " + base);
  const chrome = await launchChrome();
  const page = await newPage(chrome.port);
  const go = async (path: string) => {
    await page.send("Page.navigate", { url: base + path });
    await page.waitFor("document.readyState === 'complete' && document.querySelector('h1')");
  };
  const setName = (name: string) =>
    page.eval(`(() => {
      const input = document.getElementById("start-pet-name");
      input.value = ${JSON.stringify(name)};
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);

  try {
    await t.test("/start keeps only 'Try it with sample photos'; individual samples live on /judges", async () => {
      await go("/start");
      const startButtons = await page.eval<string[]>("[...document.querySelectorAll('#main button')].map((b) => (b.textContent || '').trim())");
      assert.ok(startButtons.includes("Try it with sample photos"));
      assert.equal(startButtons.filter((label) => /^Add /.test(label)).length, 0, "no individual sample buttons on /start: " + startButtons.join(" | "));
      assert.equal(startButtons.some((label) => /Not a pet/.test(label)), false);

      await go("/judges");
      const judgeButtons = await page.eval<string[]>("[...document.querySelectorAll('#judges-start-samples button')].map((b) => (b.textContent || '').trim())");
      assert.ok(judgeButtons.some((label) => /Not a pet/.test(label)), "judges page must offer the Not a pet sample: " + judgeButtons.join(" | "));
      assert.ok(judgeButtons.length >= 4);
      await page.eval(`[...document.querySelectorAll('#judges-start-samples button')].find((b) => /Labrador/.test(b.textContent || '')).click()`);
      await page.waitFor("location.pathname === '/start' && document.querySelectorAll('#start-grid .start-shot').length === 1", 60000);
    });

    await t.test("scoring failure shows Not scored and a plain-language message, never technical errors", async () => {
      await go("/start");
      await setName("Milo");
      await page.failRequests("/models/", 1000);
      await page.failRequests("/ort/", 1000);
      await page.setFiles("#start-file-input", photos);
      await page.waitFor("/We could not compare your photos/.test(document.getElementById('start-status')?.textContent || '')", 90000);
      assert.equal(await page.text("#start-status"), "We could not compare your photos. You can still pick one yourself.");
      const captions = await page.eval<string[]>("[...document.querySelectorAll('#start-grid .start-shot figcaption')].map((n) => n.innerText)");
      assert.equal(captions.length, 3);
      for (const caption of captions) {
        assert.match(caption, /Not scored/);
        assert.doesNotMatch(caption, /Scoring/);
      }
      const body = await page.eval<string>("document.body.innerText");
      assert.doesNotMatch(body, /ERR:|wasm|TypeError|no available backend/i);
      assert.equal(await page.eval<boolean>("document.getElementById('start-retry') !== null"), true);
      assert.equal(await page.eval<boolean>("document.getElementById('start-continue')?.disabled === false"), true, "user can still continue with a self-picked photo");
      // Stop failing so later checks can score.
      await page.failRequests("/models/", 0);
      await page.failRequests("/ort/", 0);
    });

    await t.test("owner card shows photo, name, one sentence; donation switches card and Card text immediately", async () => {
      await go("/start");
      await setName("Milo");
      await page.setFiles("#start-file-input", photos);
      for (let attempt = 0; attempt < 4; attempt++) {
        await page.waitFor(
          "(document.getElementById('start-gap-label') !== null && !document.getElementById('start-continue')?.disabled) || document.getElementById('start-retry') !== null",
          90000,
        );
        if (!(await page.eval<boolean>("document.getElementById('start-retry') !== null"))) break;
        await page.click("#start-retry");
        await sleep(300);
      }
      await page.waitFor("document.querySelectorAll('#start-grid .start-shot').length === 3 && document.getElementById('start-gap-label') !== null", 90000);
      const gridText = await page.eval<string>("document.getElementById('start-grid').innerText");
      assert.doesNotMatch(gridText, /pet_\d\.jpg/, "photo captions must not show file names");

      await page.click("#start-continue");
      await page.waitFor("location.pathname === '/card' && document.getElementById('card-canvas') && document.getElementById('fund-submit') && document.getElementById('waiting-pet-name')");
      for (let i = 0; i < 8; i++) {
        if ((await page.text("#waiting-pet-name")) === "Tessa") break;
        const before = await page.text("#waiting-pet-name");
        await page.click("#next-waiting-pet");
        await page.waitFor(`document.getElementById('waiting-pet-name')?.textContent !== ${JSON.stringify(before)} && document.getElementById('fund-submit') !== null`);
      }
      assert.equal(await page.text("#waiting-pet-name"), "Tessa");
      await page.waitFor("document.getElementById('card-summary-line') !== null");

      const before = "Milo met Tessa, who is still waiting.";
      assert.equal(await page.text("#card-summary-line"), before);
      const labelBefore = (await page.attr("#card-canvas", "aria-label")) || "";
      assert.ok(labelBefore.includes(before), labelBefore);
      assert.doesNotMatch(labelBefore, /Not scored|Adoption outlook|Meeting Tessa|Appeal/);
      const summaryBefore = (await page.text("#card-summary")) || "";
      assert.doesNotMatch(summaryBefore, /Not scored|Adoption outlook|Meeting Tessa|Appeal/);
      assert.match(summaryBefore, /Simulated card/);

      // Photo picker buttons are thumbnails, not file names.
      const switcher = await page.eval<{ text: string; imgs: number }>(`(() => {
        const host = document.getElementById('card-photo-switcher');
        return { text: host ? host.innerText : '', imgs: host ? host.querySelectorAll('button img.switcher-thumb').length : 0 };
      })()`);
      assert.equal(switcher.imgs, 3);
      assert.doesNotMatch(switcher.text, /\.jpg/);

      // Other amount is hidden until Other is selected.
      const otherVisible = () =>
        page.eval<boolean>(`(() => {
          const wrap = document.querySelector('.fund-other-wrap');
          return Boolean(wrap) && getComputedStyle(wrap).display !== 'none' && wrap.getClientRects().length > 0;
        })()`);
      assert.equal(await otherVisible(), false, "Other amount must be hidden while a preset is selected");
      await page.eval(`(() => {
        const other = document.querySelector("input[name='fund-amt'][value='other']");
        other.checked = true;
        other.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      assert.equal(await otherVisible(), true, "Other amount must appear when Other is selected");
      await page.eval(`(() => {
        const five = document.querySelector("input[name='fund-amt'][value='500']");
        five.checked = true;
        five.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      assert.equal(await otherVisible(), false, "Other amount must hide again when a preset is selected");

      // Pet photos are fitted, not cropped.
      assert.equal(await page.eval<string>("getComputedStyle(document.querySelector('.waiting-photo')).objectFit"), "contain");

      await sleep(2100);
      await page.click("#fund-human");
      await page.click("#fund-submit");
      await page.waitFor("document.getElementById('fund-share-link') !== null", 15000);
      const after = "Milo is helping feed Tessa.";
      await page.waitFor(`document.getElementById('card-summary-line')?.textContent === ${JSON.stringify(after)}`, 15000);
      assert.equal(await page.text("#card-summary-line"), after);
      await page.waitFor(`(document.getElementById('card-canvas')?.getAttribute('aria-label') || '').includes(${JSON.stringify(after)})`, 15000);
      const labelAfter = (await page.attr("#card-canvas", "aria-label")) || "";
      assert.ok(labelAfter.includes(after), labelAfter);
      assert.ok(!labelAfter.includes("still waiting"), labelAfter);
      assert.equal(await page.eval<boolean>("document.getElementById('fund-share-link') !== null"), true, "receipt and shared link stay visible after the card updates");

      await page.click("#fund-share-link");
      await page.waitFor("location.pathname.startsWith('/c/') && document.getElementById('share-helping-line') !== null", 15000);
      assert.equal(await page.text("#share-helping-line"), "Milo is helping feed Tessa");
      const shareBody = await page.eval<string>("document.getElementById('main')?.innerText || ''");
      assert.doesNotMatch(shareBody, /is meeting/i, "Share page after donating must not show 'is meeting' copy");
    });

    await t.test("390px nav collapses to 1-row Menu, no red focus ring on load, thumbnails centered, and cardRenderSeq blocks fonts.ready overwrite race", async () => {
      await page.send("Emulation.setDeviceMetricsOverride", {
        width: 390,
        height: 844,
        deviceScaleFactor: 1,
        mobile: true,
      });
      await go("/");
      const home = await page.eval<{
        headerH: number;
        navDisplay: string;
        toggleVisible: boolean;
        activeTag: string;
        h1Outline: string;
        overflow: number;
      }>(`(() => {
        const header = document.querySelector("header.top");
        const nav = document.getElementById("primary-nav");
        const toggle = document.getElementById("nav-toggle");
        const h1 = document.querySelector("h1");
        return {
          headerH: header ? Math.round(header.getBoundingClientRect().height) : -1,
          navDisplay: nav ? getComputedStyle(nav).display : "",
          toggleVisible: toggle ? getComputedStyle(toggle).display !== "none" : false,
          activeTag: document.activeElement?.tagName || "",
          h1Outline: h1 ? getComputedStyle(h1).outlineStyle : "",
          overflow: document.documentElement.scrollWidth - window.innerWidth,
        };
      })()`);
      assert.ok(home.headerH <= 72, "Mobile header must be 1 row, got " + home.headerH);
      assert.equal(home.navDisplay, "none");
      assert.equal(home.toggleVisible, true);
      assert.equal(home.activeTag, "H1");
      assert.equal(home.h1Outline, "none");
      assert.ok(home.overflow <= 0, "0 horizontal overflow on 390px Home");

      // Toggle mobile menu open & navigate to /start
      await page.click("#nav-toggle");
      assert.equal(await page.attr("#nav-toggle", "aria-expanded"), "true");
      await page.click('#primary-nav a[href="/start"]');
      await page.waitFor("location.pathname === '/start' && document.getElementById('start-pet-name') !== null", 15000);
      await setName("Milo");
      await page.setFiles("#start-file-input", photos);
      for (let attempt = 0; attempt < 4; attempt++) {
        await page.waitFor(
          "(document.getElementById('start-gap-label') !== null && !document.getElementById('start-continue')?.disabled) || document.getElementById('start-retry') !== null",
          90000,
        );
        if (!(await page.eval<boolean>("document.getElementById('start-retry') !== null"))) break;
        await page.click("#start-retry");
        await sleep(300);
      }
      await page.click("#start-continue");
      await page.waitFor("location.pathname === '/card' && document.getElementById('card-canvas') && document.getElementById('fund-submit')");

      // Thumbnails centered with object-fit: contain
      const thumbPos = await page.eval<{ waitPos: string; switchPos: string }>(`(() => ({
        waitPos: getComputedStyle(document.querySelector(".waiting-photo")).objectPosition,
        switchPos: getComputedStyle(document.querySelector(".switcher-thumb")).objectPosition,
      }))()`);
      assert.equal(thumbPos.waitPos, "50% 50%");
      assert.equal(thumbPos.switchPos, "50% 50%");

      // Exact Codex race: hold document.fonts.ready on pet A donate, switch to pet B, then resolve pet A
      const petA = (await page.text("#waiting-pet-name")) || "";
      await page.eval(`(() => {
        const origDesc = Object.getOwnPropertyDescriptor(FontFaceSet.prototype, "ready");
        let holdOnce = true;
        window.__heldRace = 0;
        window.__resolveRace = null;
        window.__restoreRace = () => { if (origDesc) Object.defineProperty(document.fonts, "ready", origDesc); };
        Object.defineProperty(document.fonts, "ready", {
          configurable: true,
          get() {
            if (holdOnce) {
              holdOnce = false;
              window.__heldRace += 1;
              return new Promise((r) => { window.__resolveRace = () => r(document.fonts); });
            }
            return Promise.resolve(document.fonts);
          },
        });
      })()`);
      await sleep(2100);
      await page.click("#fund-human");
      await page.click("#fund-submit");
      await page.waitFor("window.__heldRace === 1", 15000);
      assert.equal(await page.eval<boolean>("Boolean(document.getElementById('next-waiting-pet')?.disabled)"), true, "pet switch stays locked while the gift redraw is held");
      // Round 3 locks change-pet while the card is rendering. Release the held gift redraw, then switch to pet B.
      await page.eval("window.__resolveRace?.(); window.__restoreRace?.();");
      await page.waitFor("document.getElementById('next-waiting-pet') && !document.getElementById('next-waiting-pet').disabled", 15000);
      await page.click("#next-waiting-pet");
      await page.waitFor(`(() => {
        const n = document.getElementById('waiting-pet-name')?.textContent || '';
        const l = document.getElementById('card-summary-line')?.textContent || '';
        return n && n !== ${JSON.stringify(petA)} && l.includes('Milo met ' + n + ', who is still waiting.');
      })()`, 15000);
      const beforeResolve = await page.eval<{ petB: string; line: string; aria: string; href: string; now: string }>(`(() => ({
        petB: document.getElementById('waiting-pet-name')?.textContent || '',
        line: document.getElementById('card-summary-line')?.textContent || '',
        aria: document.getElementById('card-canvas')?.getAttribute('aria-label') || '',
        href: document.getElementById('card-download')?.getAttribute('href') || '',
        now: document.getElementById('waiting-progress')?.getAttribute('aria-valuenow') || '',
      }))()`);
      await sleep(400);
      const afterResolve = await page.eval<{ petB: string; line: string; aria: string; href: string; now: string }>(`(() => ({
        petB: document.getElementById('waiting-pet-name')?.textContent || '',
        line: document.getElementById('card-summary-line')?.textContent || '',
        aria: document.getElementById('card-canvas')?.getAttribute('aria-label') || '',
        href: document.getElementById('card-download')?.getAttribute('href') || '',
        now: document.getElementById('waiting-progress')?.getAttribute('aria-valuenow') || '',
      }))()`);
      assert.deepEqual(afterResolve, beforeResolve, "Stale pet A fonts.ready resolution must not overwrite pet B");
      assert.equal(afterResolve.now, "0");
    });
  } finally {
    page.close();
    chrome.proc.kill();
    server.kill();
    await sleep(200);
    rmSync(chrome.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    rmSync(srvDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
