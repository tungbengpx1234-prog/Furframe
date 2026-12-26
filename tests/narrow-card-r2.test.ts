/**
 * Codex narrow /card round 1 (issue #18 comment 8105061419).
 * P1: a stale gift/skip completion after Start over must not wipe the new card form.
 * P2: Skip failure must restore the previously selected amount, including $15.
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
const PORT = 4202;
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

const skip = !CHROME
  ? "Chrome not found"
  : !existsSync(new URL("../dist/index.html", import.meta.url)) || !existsSync(new URL("../build/server.mjs", import.meta.url))
    ? "build missing: run npm run build"
    : false;

test("narrow /card round 1: stale Start over completion and Skip amount restore", { skip, timeout: 600000 }, async (t) => {
  const repoRoot = process.cwd();
  const srvDir = mkdtempSync(join(tmpdir(), "furframe-narrow-r2-srv-"));
  for (const name of ["dist", "migrations", "build", "node_modules"]) symlinkSync(join(repoRoot, name), join(srvDir, name));
  const photoA = join(srvDir, "photo-a.jpg");
  const photoB = join(srvDir, "photo-b.jpg");
  await sharp(join(repoRoot, "public/samples/labrador.jpg")).jpeg().toFile(photoA);
  await sharp(join(repoRoot, "public/samples/puppy.jpg")).jpeg().toFile(photoB);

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

  const setName = (name: string) =>
    page.eval(`(() => {
      const input = document.getElementById("start-pet-name");
      input.value = ${JSON.stringify(name)};
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);

  const pickWaitingPet = async (name: string) => {
    await page.waitFor("document.getElementById('start-waiting-pet-name') !== null");
    for (let i = 0; i < 12; i++) {
      if ((await page.text("#start-waiting-pet-name")) === name) return;
      await page.click("#start-next-waiting-pet");
      await sleep(80);
    }
    assert.equal(await page.text("#start-waiting-pet-name"), name);
  };

  const waitScored = async () => {
    for (let attempt = 0; attempt < 4; attempt++) {
      await page.waitFor(
        "(!document.getElementById('start-continue')?.disabled && document.querySelectorAll('#start-grid .start-shot').length >= 1) || document.getElementById('start-retry') !== null",
        90000,
      );
      if (!(await page.eval<boolean>("document.getElementById('start-retry') !== null"))) break;
      await page.click("#start-retry");
      await sleep(300);
    }
  };

  const selectPhoto = async (index: number) => {
    const ok = await page.eval<boolean>(`(() => {
      const shots = [...document.querySelectorAll("#start-grid .start-shot")];
      const btn = shots[${index}]?.querySelector("button[id^='start-select-']");
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    assert.equal(ok, true, `photo #${index + 1} select button missing`);
  };

  const openCardA = async () => {
    await go("/start");
    await setName("Old navigation");
    await page.setFiles("#start-file-input", [photoA, photoB]);
    await waitScored();
    await selectPhoto(0);
    await pickWaitingPet("Nori");
    await page.click("#start-continue");
    await page.waitFor(
      "location.pathname === '/card' && document.getElementById('card-canvas') && document.getElementById('fund-submit') && document.getElementById('waiting-pet-name')",
    );
    assert.equal(await page.text("#waiting-pet-name"), "Nori");
  };

  const installHolds = () =>
    page.eval(`(() => {
      if (!window.__r2nInstalled) {
        window.__r2nInstalled = true;
        const origFetch = window.fetch.bind(window);
        window.__checkoutBodies = [];
        window.__cardPosts = [];
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input.url;
          const method = (init && init.method) || (typeof input === "object" && input.method) || "GET";
          if (url.includes("/api/form-token") && method === "GET" && window.__holdToken) {
            window.__tokenHeld = (window.__tokenHeld || 0) + 1;
            await new Promise((resolve) => { window.__tokenWaiters.push(resolve); });
          }
          if (url.includes("/api/checkout") && init && typeof init.body === "string") {
            try { window.__checkoutBodies.push(JSON.parse(init.body)); } catch {}
          }
          if (url.includes("/api/cards") && method === "POST") {
            window.__cardPosts.push(1);
            window.__cardDone = (window.__cardDone || 0);
            if (window.__holdCards) {
              window.__cardsHeld = (window.__cardsHeld || 0) + 1;
              await new Promise((resolve) => { window.__cardWaiters.push(resolve); });
            }
            if (window.__failCards === "500") {
              return new Response(JSON.stringify({ ok: false, error: "fixture card failure" }), { status: 500, headers: { "content-type": "application/json" } });
            }
            if (window.__failCards === "throw") {
              throw new TypeError("fixture card network failure");
            }
          }
          const res = await origFetch(input, init);
          if (url.includes("/api/cards") && method === "POST") window.__cardDone = (window.__cardDone || 0) + 1;
          return res;
        };
      }
      window.__holdToken = false;
      window.__tokenHeld = 0;
      window.__tokenWaiters = [];
      window.__holdCards = false;
      window.__cardsHeld = 0;
      window.__cardWaiters = [];
      window.__failCards = "";
      window.__checkoutBodies = [];
      window.__cardPosts = [];
      window.__cardDone = 0;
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

  const startOverToB = async () => {
    await page.click("#card-start-over");
    await page.waitFor("location.pathname === '/start' && document.getElementById('start-continue')");
    await setName("New navigation");
    await selectPhoto(1);
    await pickWaitingPet("Bruno");
    await page.eval("window.__fontArmed = true");
    await page.click("#start-continue");
    await page.waitFor("location.pathname === '/card' && window.__fontHeld === 1", 20000);
  };

  const assertCardBReady = async () => {
    await page.waitFor("document.getElementById('card-canvas') && document.getElementById('waiting-pet-name')", 20000);
    assert.equal(await page.text("#waiting-pet-name"), "Bruno");
    const line = (await page.text("#card-summary-line")) || "";
    assert.match(line, /New navigation/);
    assert.match(line, /Bruno/);
    const formPresent = await page.eval<boolean>(
      "document.getElementById('fundraising-form') !== null || document.getElementById('fund-sending') !== null || document.getElementById('fund-status') !== null || document.getElementById('fund-skip') !== null || document.getElementById('skip-confirmation') !== null",
    );
    assert.equal(formPresent, true, "card B must still offer the form, Sending, receipt, or Skip");
    assert.equal(await page.eval<boolean>("document.getElementById('fund-submit') !== null && document.getElementById('fund-skip') !== null"), true, "card B must remount Help feed and Skip");
  };

  try {
    await t.test("P1 gift: stale Help feed completion after Start over leaves card B form intact", async () => {
      await resetServer();
      await openCardA();
      await installHolds();
      await page.eval("window.__holdToken = true");
      await page.eval(`(() => { const box = document.getElementById("fund-human"); if (box && !box.checked) box.click(); })()`);
      await page.click("#fund-submit");
      await page.waitFor("document.getElementById('fund-sending') !== null && window.__tokenHeld >= 1", 15000);
      await startOverToB();
      await page.eval("window.__holdToken = false; (window.__tokenWaiters || []).splice(0).forEach((resolve) => resolve())");
      await page.waitFor("window.__checkoutBodies.length >= 1 && window.__cardDone >= 1", 20000);
      await sleep(300);
      const bodies = await page.eval<any[]>("window.__checkoutBodies");
      assert.equal(bodies[0].amountCents, 300);
      assert.equal(bodies[0].waitingPetId, "wait-nori");
      assert.equal(bodies[0].petName, "Old navigation");
      assert.equal(await page.eval<boolean>("window.__fontHeld === 1 && document.getElementById('card-canvas') === null"), true, "card B draw must still be held when gift A completes");
      await page.eval("window.__releaseFont && window.__releaseFont(); window.__restoreFont && window.__restoreFont()");
      await assertCardBReady();
    });

    await t.test("P1 skip: stale Skip completion after Start over leaves card B form intact", async () => {
      await resetServer();
      await openCardA();
      await installHolds();
      await page.eval("window.__holdCards = true");
      await page.click("#fund-skip");
      await page.waitFor("document.getElementById('fund-sending') !== null && window.__cardsHeld >= 1", 20000);
      await startOverToB();
      await page.eval("window.__holdCards = false; (window.__cardWaiters || []).splice(0).forEach((resolve) => resolve())");
      await page.waitFor("window.__cardDone >= 1", 20000);
      await sleep(300);
      assert.equal(await page.eval<boolean>("window.__fontHeld === 1 && document.getElementById('card-canvas') === null"), true, "card B draw must still be held when skip A completes");
      await page.eval("window.__releaseFont && window.__releaseFont(); window.__restoreFont && window.__restoreFont()");
      await assertCardBReady();
    });

    await t.test("P2 skip HTTP 500 restores the previously selected $15 amount", async () => {
      await resetServer();
      await openCardA();
      await installHolds();
      await page.eval(`(() => {
        const radio = document.querySelector("input[name='fund-amt'][value='1500']");
        radio.checked = true;
        radio.dispatchEvent(new Event("change", { bubbles: true }));
        document.getElementById("fund-who").value = "Pat";
      })()`);
      assert.equal(await page.eval<string>("document.querySelector(\"input[name='fund-amt']:checked\")?.value || ''"), "1500");
      await page.eval("window.__failCards = '500'");
      await page.click("#fund-skip");
      await page.waitFor("document.getElementById('fundraising-form') !== null && /We could not record your demo gift/.test(document.getElementById('fund-status')?.textContent || '')", 20000);
      assert.equal(await page.eval<number>("window.__checkoutBodies.length"), 0);
      assert.equal(await page.eval<number>("window.__cardPosts.length"), 1);
      assert.equal(await page.eval<string>("document.querySelector(\"input[name='fund-amt']:checked\")?.value || ''"), "1500");
      assert.equal(await page.eval<string>("document.getElementById('fund-who')?.value || ''"), "Pat");
    });

    await t.test("P2 skip throw restores the previously selected $15 amount", async () => {
      await resetServer();
      await openCardA();
      await installHolds();
      await page.eval(`(() => {
        const radio = document.querySelector("input[name='fund-amt'][value='1500']");
        radio.checked = true;
        radio.dispatchEvent(new Event("change", { bubbles: true }));
        document.getElementById("fund-who").value = "Pat";
      })()`);
      await page.eval("window.__failCards = 'throw'");
      await page.click("#fund-skip");
      await page.waitFor("document.getElementById('fundraising-form') !== null && /We could not record your demo gift/.test(document.getElementById('fund-status')?.textContent || '')", 20000);
      assert.equal(await page.eval<number>("window.__checkoutBodies.length"), 0);
      assert.equal(await page.eval<string>("document.querySelector(\"input[name='fund-amt']:checked\")?.value || ''"), "1500");
      assert.equal(await page.eval<string>("document.getElementById('fund-who')?.value || ''"), "Pat");
    });
  } finally {
    page.close();
    chrome.proc.kill();
    server.kill();
    await sleep(400);
    try {
      rmSync(chrome.dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
    } catch {
      /* leftover */
    }
    try {
      rmSync(srvDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
    } catch {
      /* leftover */
    }
  }
});
