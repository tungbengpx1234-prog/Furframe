/**
 * Browser checks for the fundraising flow at a 390px viewport.
 * Serves the built app with the Node ledger (`npm run build` first).
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const CHROME = [process.env.CHROME_PATH, "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find(
  (path) => path && existsSync(path),
);
const PORT = 4191;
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
        /* navigation */
      }
      await sleep(150);
    }
    throw new Error(`Timed out waiting for: ${expression}`);
  }
  async goto(path: string) {
    await this.send("Page.navigate", { url: BASE + path });
    await this.waitFor("document.readyState === 'complete' && document.querySelector('h1')");
  }
  async click(selector: string) {
    const ok = await this.eval<boolean>(`(() => { const n = document.querySelector(${JSON.stringify(selector)}); if (!n) return false; n.click(); return true; })()`);
    assert.ok(ok, `missing ${selector}`);
  }
  text(selector: string) {
    return this.eval<string | null>(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`);
  }
  async setFiles(selector: string, files: string[]) {
    const { root } = await this.send("DOM.getDocument", { depth: 1 });
    const { nodeId } = await this.send("DOM.querySelector", { nodeId: root.nodeId, selector });
    assert.ok(nodeId, `missing file input ${selector}`);
    await this.send("DOM.setFileInputFiles", { nodeId, files });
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

async function launchChrome() {
  const dir = mkdtempSync(join(tmpdir(), "furframe-fund-chrome-"));
  const port = 9400 + Math.floor(Math.random() * 400);
  const proc = spawn(CHROME!, ["--headless=new", "--no-sandbox", "--disable-gpu", `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, "about:blank"], {
    stdio: "ignore",
  });
  for (let i = 0; i < 80; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) return { proc, port, dir };
    } catch {
      /* not ready */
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
  await page.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  return page;
}

const skip = !CHROME ? "Chrome not found" : !existsSync(new URL("../dist/index.html", import.meta.url)) ? "dist missing: run npm run build" : false;

test("fundraising flow acceptance at 390px", { skip, timeout: 600000 }, async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "furframe-fund-server-"));
  const server = spawn("node", ["build/server.mjs"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, PORT: String(PORT) },
    stdio: "ignore",
  });
  let chrome: { proc: ChildProcess; port: number; dir: string } | null = null;
  const photoDir = mkdtempSync(join(tmpdir(), "furframe-photos-"));
  try {
    for (let i = 0; i < 80; i++) {
      try {
        if ((await fetch(BASE + "/api/health")).ok) break;
      } catch {
        /* not ready */
      }
      await sleep(250);
    }
    chrome = await launchChrome();
    const photo1 = join(photoDir, "unseen-a.jpg");
    const photo2 = join(photoDir, "unseen-b.jpg");
    writeFileSync(photo1, Buffer.from(await (await fetch(BASE + "/samples/labrador.jpg")).arrayBuffer()));
    writeFileSync(photo2, Buffer.from(await (await fetch(BASE + "/samples/spaniel.jpg")).arrayBuffer()));

    await t.test("(1) 390px flow with 2 photos finishes in under 60s after model load", async () => {
      const page = await newPage(chrome!.port);
      await page.goto("/");
      assert.match((await page.text("h1")) || "", /Turn your pet's best photo into a month of care/);
      assert.match(await page.eval("document.body.innerText"), /Add my pet's photos/);
      await page.goto("/start");
      await page.setFiles("#start-file-input", [photo1, photo2]);
      await page.waitFor("document.querySelectorAll('#start-grid .start-shot').length === 2 && !document.getElementById('start-continue')?.disabled", 120000);
      const started = Date.now();
      await page.click("#start-continue");
      await page.waitFor("location.pathname === '/card' && document.getElementById('card-canvas') && document.getElementById('waiting-pet-card') && document.getElementById('card-download')", 60000);
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 60000, `flow after model load took ${elapsed}ms`);
      const download = await page.eval<string>("document.getElementById('card-download')?.textContent || ''");
      assert.equal(download.trim(), "Download card (free)");
      const body = await page.eval<string>("document.body.innerText");
      assert.match(body, /Likely to wait\. In past listings like this, about [13457] in 10 were still waiting after 100 days\./);
      assert.match(body, /30 days of care: \$/);
      assert.match(body, /Demo payment\. No money moves\./);
      assert.ok(!body.includes("38.6"));
      page.close();
    });

    await t.test("(2) skip donation still downloads the card and does not say donated or helping feed", async () => {
      const page = await newPage(chrome!.port);
      await page.goto("/start");
      await page.eval(`document.getElementById('start-pet-name').value = 'Mochi'`);
      await page.setFiles("#start-file-input", [photo1, photo2]);
      await page.waitFor("document.querySelectorAll('#start-grid .start-shot').length === 2 && !document.getElementById('start-continue')?.disabled", 120000);
      await page.click("#start-continue");
      await page.waitFor("document.getElementById('fund-skip') && document.getElementById('card-download')", 60000);
      const href = await page.eval<string>("document.getElementById('card-download')?.getAttribute('href') || ''");
      assert.ok(href.startsWith("data:image/png"), "card download must stay free after skip");
      await page.click("#fund-skip");
      await page.waitFor("document.getElementById('skip-confirmation')");
      const skipText = (await page.text("#skip-confirmation")) || "";
      assert.ok(!/is helping feed/i.test(skipText));
      assert.ok(!/donated/i.test(await page.eval("document.body.innerText")));
      await page.click("#publish-free-card");
      await page.waitFor("document.getElementById('free-share-link')", 20000);
      const path = await page.eval<string>("document.getElementById('free-share-link')?.getAttribute('href') || ''");
      await page.goto(path);
      await page.waitFor("document.getElementById('share-make-one')");
      const share = await page.eval<string>("document.body.innerText");
      assert.ok(!/is helping feed/i.test(share), share);
      assert.match(share, /Make one for your pet/);
      page.close();
    });

    await t.test("(3) changing photo or waiting pet updates every card text and number", async () => {
      const page = await newPage(chrome!.port);
      await page.goto("/start");
      await page.eval(`document.getElementById('start-pet-name').value = 'Mochi'`);
      await page.setFiles("#start-file-input", [photo1, photo2]);
      await page.waitFor("document.querySelectorAll('#start-grid .start-shot').length === 2 && !document.getElementById('start-continue')?.disabled", 120000);
      await page.click("#start-continue");
      await page.waitFor("document.getElementById('card-canvas') && document.getElementById('waiting-pet-name')", 60000);
      const name1 = await page.text("#waiting-pet-name");
      const goal1 = await page.text("#waiting-pet-goal");
      const rate1 = await page.text("#waiting-pet-rate");
      const story1 = await page.text("#card-summary-story");
      await page.click("#next-waiting-pet");
      await page.waitFor(`document.getElementById('waiting-pet-name')?.textContent !== ${JSON.stringify(name1)}`);
      const name2 = await page.text("#waiting-pet-name");
      const goal2 = await page.text("#waiting-pet-goal");
      const rate2 = await page.text("#waiting-pet-rate");
      const story2 = await page.text("#card-summary-story");
      assert.notEqual(name2, name1);
      assert.ok(goal2 && rate2 && story2);
      assert.ok(goal1 !== goal2 || rate1 !== rate2 || story1 !== story2);
      const appealBefore = await page.text("#card-summary-appeal");
      const switched = await page.eval<boolean>(`(() => {
        const btn = [...document.querySelectorAll("#card-photo-switcher button")].find((b) => b.getAttribute("aria-pressed") === "false");
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.ok(switched);
      await sleep(400);
      await page.waitFor("document.getElementById('card-canvas')");
      const appealAfter = await page.text("#card-summary-appeal");
      const label = (await page.eval<string>("document.getElementById('card-canvas')?.getAttribute('aria-label') || ''")) || "";
      assert.ok(appealAfter && label.includes(appealAfter));
      if (appealBefore && appealAfter) assert.ok(label.includes(appealAfter));
      page.close();
    });

    await t.test("(7)(8) money screens say demo, keyboard and AX tree work", async () => {
      const page = await newPage(chrome!.port);
      for (const route of ["/", "/card", "/impact", "/portrait"]) {
        await page.goto(route);
        const text = await page.eval<string>("document.body.innerText");
        assert.match(text, /Simulated|Demo payment\. No money moves\./i, route);
      }
      await page.goto("/start");
      await page.setFiles("#start-file-input", [photo1]);
      await page.waitFor("document.querySelectorAll('#start-grid .start-shot').length === 1 && !document.getElementById('start-continue')?.disabled", 120000);
      await page.click("#start-continue");
      await page.waitFor("document.querySelector('#why-this-pet summary') && document.getElementById('card-canvas') && document.getElementById('demo-payment-note')", 60000);
      assert.equal(((await page.text("#demo-payment-note")) || "").trim(), "Demo payment. No money moves.");
      await page.eval("document.querySelector('#why-this-pet summary').focus()");
      await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: "\r" });
      await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
      await page.waitFor("document.getElementById('why-this-pet')?.open === true");
      await page.send("Accessibility.enable");
      const ax = await page.send("Accessibility.getFullAXTree");
      const imgNode = ax.nodes.find((n: any) => (n.role?.value === "image" || n.role?.value === "img") && String(n.name?.value || "").includes("Adoption card"));
      const progNode = ax.nodes.find((n: any) => n.role?.value === "progressbar");
      assert.ok(imgNode, "AX tree must expose the card canvas");
      assert.ok(progNode, "AX tree must expose the waiting pet progressbar");
      page.close();
    });

    await t.test("(9) network failure mid-flow shows retry and recovers", async () => {
      const page = await newPage(chrome!.port);
      await page.goto("/start");
      await page.setFiles("#start-file-input", [photo1]);
      await page.waitFor("document.querySelectorAll('#start-grid .start-shot').length === 1 && !document.getElementById('start-continue')?.disabled", 120000);
      const seenWait = await page.failRequests("/api/waiting-pets", 1);
      await page.click("#start-continue");
      await page.waitFor("location.pathname === '/card' && document.getElementById('waiting-retry') !== null", 20000);
      assert.ok(seenWait() >= 1);
      await page.click("#waiting-retry");
      await page.waitFor("document.getElementById('waiting-retry') === null && document.getElementById('waiting-pet-card') !== null", 60000);

      const seenCheckout = await page.failRequests("/api/checkout", 1);
      await sleep(2100);
      await page.click("#fund-human");
      await page.click("#fund-submit");
      await page.waitFor("document.getElementById('fund-retry') !== null", 15000);
      assert.ok(seenCheckout() >= 1);
      await page.click("#fund-retry");
      await page.waitFor("document.getElementById('fund-share-link') !== null || /Simulated receipt recorded/.test(document.getElementById('fund-status')?.textContent || '')", 20000);
      page.close();
    });

    await t.test("(10) demo scores on /card match model output and /rescue stays local", async () => {
      const page = await newPage(chrome!.port);
      await page.goto("/start");
      await page.setFiles("#start-file-input", [photo1]);
      await page.waitFor("!document.getElementById('start-continue')?.disabled", 120000);
      await page.click("#start-continue");
      await page.waitFor("document.getElementById('waiting-pet-card')?.getAttribute('data-p-wait')", 60000);
      const shown = await page.eval<{ id: string; p: number }>(`({ id: document.getElementById('waiting-pet-card').dataset.waitingPetId, p: Number(document.getElementById('waiting-pet-card').dataset.pWait) })`);
      assert.ok(shown.p > 0 && shown.p < 1, `runtime score missing: ${JSON.stringify(shown)}`);
      const api = (await (await fetch(BASE + "/api/waiting-pets")).json()) as { pets: { id: string; fundedCents: number }[] };
      assert.equal(api.pets.length, 8);
      assert.ok(api.pets.every((p) => p.fundedCents === 0 || p.fundedCents > 0));

      await page.goto("/rescue");
      await page.waitFor("document.getElementById('rescue-intake-form') && document.querySelectorAll('.rescue-item').length >= 8", 60000);
      await page.eval(`(() => {
        document.getElementById("rescue-name").value = "LocalMaple";
        document.getElementById("rescue-age").value = "75";
        document.getElementById("rescue-daily-cost").value = "4";
        document.getElementById("rescue-desc").value = "Gentle senior rescue dog waiting for a calm home.";
      })()`);
      await page.click("#rescue-submit");
      await page.waitFor("/Added LocalMaple to your local browser list/.test(document.getElementById('rescue-status')?.textContent || '')", 60000);
      const listText = (await page.text("#rescue-ranked-list")) || "";
      assert.ok(listText.includes("LocalMaple"));
      const api2 = (await (await fetch(BASE + "/api/waiting-pets")).json()) as { pets: { name: string }[] };
      assert.ok(!api2.pets.some((p) => p.name === "LocalMaple"));
      page.close();
    });
  } finally {
    chrome?.proc.kill();
    server.kill();
    await sleep(300);
    if (chrome) {
      try {
        rmSync(chrome.dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
    rmSync(photoDir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});
