/**
 * Round 2 P1 race checks (issue #18): one draw path, state updated on click, publish reads current selection.
 * Both completion orders for a photo switch and a pet switch while a checkout is held.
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
const PORT = 4198;
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class Page {
  private id = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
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
  const dir = mkdtempSync(join(tmpdir(), "furframe-r2-chrome-"));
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
  await page.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  return page;
}

const skip = !CHROME
  ? "Chrome not found"
  : !existsSync(new URL("../dist/index.html", import.meta.url)) || !existsSync(new URL("../build/server.mjs", import.meta.url))
    ? "build missing: run npm run build"
    : false;

type Snap = {
  pressed: string;
  canvas: string;
  download: string;
  line: string;
  aria: string;
  pet: string;
  petId: string;
  legend: string;
  submit: string;
  status: string;
  progress: string;
};

const snapExpr = `(() => {
  const pressed = [...document.querySelectorAll("#card-photo-switcher button")]
    .filter((b) => b.getAttribute("aria-pressed") === "true")
    .map((b) => (b.textContent || "").trim())
    .join("|");
  const canvas = document.getElementById("card-canvas");
  return {
    pressed,
    canvas: canvas instanceof HTMLCanvasElement ? canvas.toDataURL() : "",
    download: document.getElementById("card-download")?.getAttribute("href") || "",
    line: document.getElementById("card-summary-line")?.textContent || "",
    aria: canvas?.getAttribute("aria-label") || "",
    pet: document.getElementById("waiting-pet-name")?.textContent || "",
    petId: document.getElementById("waiting-pet-card")?.getAttribute("data-waiting-pet-id") || "",
    legend: document.querySelector("#fundraising-form legend")?.textContent || "",
    submit: document.getElementById("fund-submit")?.textContent || "",
    status: document.getElementById("fund-status")?.textContent || "",
    progress: document.getElementById("waiting-progress")?.getAttribute("aria-valuenow") || "",
  };
})()`;

test("round 2 card race: both completion orders for photo and pet switches, publish matches displayed photo", { skip, timeout: 600000 }, async (t) => {
  const repoRoot = process.cwd();
  const srvDir = mkdtempSync(join(tmpdir(), "furframe-r2-srv-"));
  for (const name of ["dist", "migrations", "build", "node_modules"]) symlinkSync(join(repoRoot, name), join(srvDir, name));
  const photos = [0, 1, 2].map((i) => join(srvDir, `pet_${i + 1}.jpg`));
  await sharp(join(repoRoot, "public/samples/labrador.jpg")).jpeg().toFile(photos[0]!);
  await sharp(join(repoRoot, "public/samples/puppy.jpg")).jpeg().toFile(photos[1]!);
  await sharp(join(repoRoot, "public/samples/kitten.jpg")).jpeg().toFile(photos[2]!);

  let server = spawn(process.execPath, [join(srvDir, "build/server.mjs")], {
    cwd: srvDir,
    env: { ...process.env, PORT: String(PORT), HOST: "127.0.0.1" },
    stdio: "ignore",
  });
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) {
        ready = true;
        break;
      }
    } catch {
      /* starting */
    }
    await sleep(200);
  }
  assert.ok(ready, "test server did not start");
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
    for (let i = 0; i < 80; i++) {
      try {
        const r = await fetch(`${BASE}/api/health`);
        if (r.ok) return;
      } catch {
        /* starting */
      }
      await sleep(200);
    }
    throw new Error("test server did not restart");
  };

  const go = async (path: string) => {
    await page.send("Page.navigate", { url: BASE + path });
    await page.waitFor("document.readyState === 'complete' && document.querySelector('h1')");
  };

  let nameSeq = 0;
  const openCard = async () => {
    nameSeq += 1;
    const owner = "Milo" + nameSeq;
    await go("/start");
    await page.eval(`(() => {
      const input = document.getElementById("start-pet-name");
      input.value = "${owner}";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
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
    await page.waitFor("location.pathname === '/card' && document.getElementById('card-canvas') && document.getElementById('fund-submit') && document.querySelectorAll('#card-photo-switcher button').length >= 2");
    await sleep(300);
  };

  const installHolds = () =>
    page.eval(`(() => {
      if (!window.__r2Installed) {
        window.__r2Installed = true;
        const origFetch = window.fetch.bind(window);
        window.__cardPayloads = [];
        window.__checkoutBodies = [];
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input.url;
          if (url.includes("/api/checkout") && window.__holdCheckout) {
            window.__checkoutHeld = (window.__checkoutHeld || 0) + 1;
            try { window.__checkoutBodies.push(JSON.parse(init && init.body ? init.body : "{}")); } catch {}
            await new Promise((resolve) => { window.__releaseCheckout = resolve; });
          }
          if (url.includes("/api/cards") && init && typeof init.body === "string") {
            try { window.__cardPayloads.push(JSON.parse(init.body)); } catch {}
          }
          const res = await origFetch(input, init);
          if (url.includes("/api/cards") || url.includes("/api/checkout")) {
            try { const clone = res.clone(); window.__lastWrite = url + " " + res.status + " " + (await clone.text()).slice(0, 300); } catch {}
          }
          return res;
        };
      }
      window.__holdCheckout = false;
      window.__checkoutHeld = 0;
      window.__releaseCheckout = null;
      window.__cardPayloads = [];
      window.__checkoutBodies = [];
      const origDesc = Object.getOwnPropertyDescriptor(FontFaceSet.prototype, "ready");
      window.__fontArmed = false;
      window.__fontHeld = 0;
      window.__releaseFont = null;
      window.__restoreFont = () => { if (origDesc) Object.defineProperty(document.fonts, "ready", origDesc); };
      Object.defineProperty(document.fonts, "ready", {
        configurable: true,
        get() {
          if (window.__fontArmed) {
            window.__fontArmed = false;
            window.__fontHeld += 1;
            return new Promise((resolve) => { window.__releaseFont = () => resolve(document.fonts); });
          }
          return origDesc && origDesc.get ? origDesc.get.call(document.fonts) : Promise.resolve(document.fonts);
        },
      });
    })()`);

  const snap = () => page.eval<Snap>(snapExpr);

  const waitIdle = async () => {
    await page.waitFor(`(() => {
      const next = document.getElementById("next-waiting-pet");
      const submit = document.getElementById("fund-submit");
      const canvas = document.getElementById("card-canvas");
      return Boolean(canvas && next && submit && !next.disabled && !submit.disabled);
    })()`, 20000);
  };

  const clickPhoto = (label: string) =>
    page.eval(`(() => {
      const btn = [...document.querySelectorAll("#card-photo-switcher button")].find((b) => (b.textContent || "").includes(${JSON.stringify(label)}));
      if (!btn) return false;
      btn.click();
      return true;
    })()`);

  const publishNewSkip = async () => {
    const before = await page.eval<number>("window.__cardPayloads.length");
    await waitIdle();
    await page.click("#fund-skip");
    await page.waitFor("document.getElementById('publish-free-card') !== null");
    await page.click("#publish-free-card");
    try {
      await page.waitFor(`window.__cardPayloads.length > ${before} && document.getElementById('free-share-link') !== null`, 8000);
    } catch (e) {
      console.log("DEBUG", await page.eval("JSON.stringify({last: window.__lastWrite, n: window.__cardPayloads.length, status: document.getElementById('fund-status')?.textContent, skip: document.getElementById('skip-card-host')?.innerText, pub: !!document.getElementById('publish-free-card')})"));
      throw e;
    }
    return page.eval<string>(`window.__cardPayloads[window.__cardPayloads.length - 1].photoJpeg`);
  };

  const baselineJpeg = async (label: string) => {
    await waitIdle();
    await clickPhoto(label);
    await page.waitFor(`(() => {
      const btn = [...document.querySelectorAll("#card-photo-switcher button")].find((b) => (b.textContent || "").includes(${JSON.stringify(label)}));
      return btn && btn.getAttribute("aria-pressed") === "true";
    })()`);
    await waitIdle();
    return publishNewSkip();
  };

  try {
    await t.test("photo switch: checkout completes before font/draw resolves, then new publish uses Photo2", async () => {
      await resetServer();
      await openCard();
      await installHolds();
      const jpeg1 = await baselineJpeg("Photo #1");
      const jpeg2 = await baselineJpeg("Photo #2");
      assert.notEqual(jpeg1, jpeg2, "baseline photos must produce different JPEG payloads");
      await waitIdle();
      await clickPhoto("Photo #1");
      await page.waitFor(`(() => {
        const btn = [...document.querySelectorAll("#card-photo-switcher button")].find((b) => (b.textContent || "").includes("Photo #1"));
        return btn && btn.getAttribute("aria-pressed") === "true" && document.getElementById("fund-submit");
      })()`);
      await waitIdle();
      const photo1Canvas = (await snap()).canvas;

      await sleep(2100);
      await page.eval("window.__holdCheckout = true");
      await page.click("#fund-human");
      await page.click("#fund-submit");
      await page.waitFor("window.__checkoutHeld === 1", 15000);
      assert.equal(await page.eval<boolean>("Boolean(document.querySelector('#card-photo-switcher button')?.disabled)"), true, "photo switch stays locked while checkout is in flight");

      await page.eval("window.__holdCheckout = false; window.__releaseCheckout && window.__releaseCheckout()");
      await page.waitFor("(document.getElementById('fund-status')?.textContent || '').includes('Simulated receipt')", 15000);
      await waitIdle();

      await page.eval("window.__fontArmed = true");
      assert.equal(await clickPhoto("Photo #2"), true);
      await page.waitFor("window.__fontHeld === 1", 15000);
      const pressedWhileHeld = await page.eval<string>(`[...document.querySelectorAll("#card-photo-switcher button")].filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => (b.textContent || "").trim()).join("|")`);
      assert.match(pressedWhileHeld, /Photo #2/, "selected photo must update immediately on click");

      await page.eval("window.__releaseFont && window.__releaseFont(); window.__restoreFont && window.__restoreFont()");
      await page.waitFor(`(() => {
        const btn = [...document.querySelectorAll("#card-photo-switcher button")].find((b) => (b.textContent || "").includes("Photo #2"));
        return btn && btn.getAttribute("aria-pressed") === "true" && document.getElementById("fund-status") && (document.getElementById("fund-status").textContent || "").includes("Simulated receipt");
      })()`, 15000);
      await waitIdle();
      const after = await snap();
      assert.match(after.pressed, /Photo #2/, "switcher must show Photo2");
      assert.notEqual(after.canvas, photo1Canvas, "canvas must not stay on Photo1");
      assert.equal(after.download, after.canvas, "download link must match the rendered canvas");
      assert.ok(after.aria.includes(after.line), "ARIA label must match Card text");
      assert.match(after.status, /helping feed/, "receipt stays visible for the gifted pet");

      const published = await publishNewSkip();
      assert.equal(published, jpeg2, "new publish after the race must send the displayed Photo2 JPEG");
      assert.notEqual(published, jpeg1, "new publish must not send Photo1");
    });

    await t.test("photo switch: font/draw completes before checkout resolves", async () => {
      await resetServer();
      await openCard();
      await installHolds();
      const jpeg2 = await baselineJpeg("Photo #2");
      await waitIdle();
      await clickPhoto("Photo #1");
      await waitIdle();
      const photo1Canvas = (await snap()).canvas;

      await sleep(2100);
      await page.eval("window.__holdCheckout = true");
      await page.click("#fund-human");
      await page.click("#fund-submit");
      await page.waitFor("window.__checkoutHeld === 1", 15000);
      assert.equal(await page.eval<boolean>("Boolean(document.querySelector('#card-photo-switcher button')?.disabled)"), true, "photo switch stays locked while checkout is in flight");
      await page.eval("window.__holdCheckout = false; window.__releaseCheckout && window.__releaseCheckout()");
      await page.waitFor("(document.getElementById('fund-status')?.textContent || '').includes('Simulated receipt')", 15000);
      await waitIdle();

      await page.eval("window.__fontArmed = true");
      assert.equal(await clickPhoto("Photo #2"), true);
      await page.waitFor("window.__fontHeld === 1", 15000);
      await page.eval("window.__releaseFont && window.__releaseFont(); window.__restoreFont && window.__restoreFont()");
      await page.waitFor(`(() => {
        const btn = [...document.querySelectorAll("#card-photo-switcher button")].find((b) => (b.textContent || "").includes("Photo #2"));
        const canvas = document.getElementById("card-canvas");
        return btn && btn.getAttribute("aria-pressed") === "true" && canvas && canvas.toDataURL() !== ${JSON.stringify(photo1Canvas)};
      })()`, 15000);
      await waitIdle();
      const after = await snap();
      assert.match(after.pressed, /Photo #2/);
      assert.notEqual(after.canvas, photo1Canvas);
      assert.equal(after.download, after.canvas);
      assert.ok(after.aria.includes(after.line));
      const published = await publishNewSkip();
      assert.equal(published, jpeg2, "publish after font-first photo race must use Photo2");
    });

    await t.test("pet switch: checkout completes before font/draw resolves", async () => {
      await resetServer();
      await openCard();
      await installHolds();
      const petA = (await page.text("#waiting-pet-name")) || "";
      await sleep(2100);
      await page.eval("window.__holdCheckout = true");
      await page.click("#fund-human");
      await page.click("#fund-submit");
      await page.waitFor("window.__checkoutHeld === 1", 15000);
      const giftedId = await page.eval<string>("window.__checkoutBodies[0]?.waitingPetId || ''");
      assert.equal(await page.eval<boolean>("Boolean(document.getElementById('next-waiting-pet')?.disabled)"), true, "pet switch stays locked while checkout is in flight");

      await page.eval("window.__holdCheckout = false; window.__releaseCheckout && window.__releaseCheckout()");
      await page.waitFor("(document.getElementById('fund-status')?.textContent || '').includes('Simulated receipt')", 15000);
      await waitIdle();

      await page.eval("window.__fontArmed = true");
      await page.click("#next-waiting-pet");
      await page.waitFor("window.__fontHeld === 1", 15000);
      await page.eval("window.__releaseFont && window.__releaseFont(); window.__restoreFont && window.__restoreFont()");
      await page.waitFor(`(document.getElementById('waiting-pet-name')?.textContent || '') !== ${JSON.stringify(petA)}`, 15000);
      await waitIdle();
      const after = await snap();
      assert.notEqual(after.pet, petA, "pet switch must not be cancelled by the old checkout");
      assert.ok(after.line.includes(after.pet), `card sentence should name the displayed pet ${after.pet}: ${after.line}`);
      assert.ok(after.aria.includes(after.line));
      assert.ok(after.legend.includes(after.pet) || after.submit.includes(after.pet), `form should belong to ${after.pet}: ${after.legend} / ${after.submit}`);
      assert.equal((after.status || "").includes(petA), false, `receipt for ${petA} stays hidden on another pet's screen: ${after.status}`);
      assert.equal(giftedId.length > 0, true);
      assert.notEqual(after.petId, giftedId, "displayed pet should be the newly selected pet");
    });

    await t.test("pet switch: font/draw completes before checkout resolves", async () => {
      await resetServer();
      await openCard();
      await installHolds();
      const petA = (await page.text("#waiting-pet-name")) || "";
      await sleep(2100);
      await page.eval("window.__holdCheckout = true");
      await page.click("#fund-human");
      await page.click("#fund-submit");
      await page.waitFor("window.__checkoutHeld === 1", 15000);
      assert.equal(await page.eval<boolean>("Boolean(document.getElementById('next-waiting-pet')?.disabled)"), true, "pet switch stays locked while checkout is in flight");
      await page.eval("window.__holdCheckout = false; window.__releaseCheckout && window.__releaseCheckout()");
      await page.waitFor("(document.getElementById('fund-status')?.textContent || '').includes('Simulated receipt')", 15000);
      await waitIdle();

      await page.eval("window.__fontArmed = true");
      await page.click("#next-waiting-pet");
      await page.waitFor("window.__fontHeld === 1", 15000);
      await page.eval("window.__releaseFont && window.__releaseFont(); window.__restoreFont && window.__restoreFont()");
      await page.waitFor(`(document.getElementById('waiting-pet-name')?.textContent || '') !== ${JSON.stringify(petA)}`, 15000);
      const petB = (await page.text("#waiting-pet-name")) || "";
      await waitIdle();
      const after = await snap();
      assert.equal(after.pet, petB, "later checkout must not switch the screen back");
      assert.ok(after.line.includes(petB), after.line);
      assert.equal((after.status || "").includes(petA), false, `receipt for ${petA} stays hidden on ${petB}: ${after.status}`);
      assert.ok(after.legend.includes(petB) || after.submit.includes(petB), after.legend);
    });

    await t.test("regressions: old fonts race settles on pet B, double-click records one gift, gift then new photo keeps the new photo", async () => {
      await resetServer();
      await openCard();
      await installHolds();
      const petA = (await page.text("#waiting-pet-name")) || "";
      await page.eval("window.__fontArmed = true");
      await sleep(2100);
      await page.click("#fund-human");
      await page.click("#fund-submit");
      try {
        await page.waitFor("window.__fontHeld === 1", 8000);
      } catch (e) {
        console.log("DEBUGREG", await page.eval("JSON.stringify({last: window.__lastWrite, status: document.getElementById('fund-status')?.textContent, submit: document.getElementById('fund-submit')?.outerHTML, human: document.getElementById('fund-human')?.checked})"));
        throw e;
      }
      assert.equal(await page.eval<boolean>("Boolean(document.getElementById('next-waiting-pet')?.disabled)"), true, "pet switch stays locked while the gift card is redrawing");
      await page.eval("window.__releaseFont && window.__releaseFont(); window.__restoreFont && window.__restoreFont()");
      await waitIdle();
      await page.click("#next-waiting-pet");
      await page.waitFor(`(document.getElementById('waiting-pet-name')?.textContent || '') !== ${JSON.stringify(petA)}`, 15000);
      await waitIdle();
      const petB = (await page.text("#waiting-pet-name")) || "";
      const lineB = (await page.text("#card-summary-line")) || "";
      assert.ok(lineB.includes(petB), lineB);
      assert.equal(await page.eval<string>("document.getElementById('waiting-progress')?.getAttribute('aria-valuenow') || ''"), "0");

      // Double-click checkout on the current pet.
      await sleep(2100);
      const beforeNow = Number(await page.eval<string>("document.getElementById('waiting-progress')?.getAttribute('aria-valuenow') || '0'"));
      await page.eval(`(() => {
        const box = document.getElementById("fund-human");
        if (box && !box.checked) box.click();
        const btn = document.getElementById("fund-submit");
        btn.click();
        btn.click();
      })()`);
      await page.waitFor("(document.getElementById('fund-status')?.textContent || '').includes('Simulated receipt')", 15000);
      await sleep(800);
      const afterNow = Number(await page.eval<string>("document.getElementById('waiting-progress')?.getAttribute('aria-valuenow') || '0'"));
      assert.equal(afterNow - beforeNow, 300, `double-click must record one $3 gift, delta ${afterNow - beforeNow}`);

      // Gift, then choose a new photo while the gift redraw is held.
      await waitIdle();
      await clickPhoto("Photo #1");
      await waitIdle();
      const canvas1 = (await snap()).canvas;
      await installHolds();
      await page.eval("window.__fontArmed = true; window.__fontHeld = 0");
      await sleep(2100);
      await page.eval(`(() => { const box = document.getElementById("fund-human"); if (box && !box.checked) box.click(); })()`);
      await page.click("#fund-submit");
      await page.waitFor("window.__fontHeld === 1", 15000);
      assert.equal(await page.eval<boolean>("Boolean(document.querySelector('#card-photo-switcher button')?.disabled)"), true, "photo switch stays locked while the gift card is redrawing");
      await page.eval("window.__releaseFont && window.__releaseFont(); window.__restoreFont && window.__restoreFont()");
      await waitIdle();
      assert.equal(await clickPhoto("Photo #2"), true);
      await page.waitFor(`(() => {
        const btn = [...document.querySelectorAll("#card-photo-switcher button")].find((b) => (b.textContent || "").includes("Photo #2"));
        const canvas = document.getElementById("card-canvas");
        return btn && btn.getAttribute("aria-pressed") === "true" && canvas && canvas.toDataURL() !== ${JSON.stringify(canvas1)};
      })()`, 15000);
      await sleep(500);
      const end = await snap();
      assert.match(end.pressed, /Photo #2/);
      assert.notEqual(end.canvas, canvas1);
      assert.equal(end.download, end.canvas);
    });
  } finally {
    page.close();
    chrome.proc.kill();
    server.kill();
    await sleep(400);
    try {
      rmSync(chrome.dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
    } catch {
      /* Chrome can keep writing the profile for a moment after kill */
    }
    try {
      rmSync(srvDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
    } catch {
      /* leftover temp files must not fail the suite */
    }
  }
});
