/**
 * Remaining card-page invariants after the /card narrowing (issue #18 comment 8104140216).
 *
 * Removed with a note: the old round-2 photo-switch and pet-switch races, including both
 * checkout/draw completion orders. Those controls no longer exist on /card. Photo and
 * waiting-pet choice now happen on /start, and a gift or skip freezes one record in the click.
 *
 * Kept: double-click records one gift; skip publishes from the frozen photo; /card has no
 * change-photo, photo switcher, or Show me another pet.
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
  const port = 9300 + Math.floor(Math.random() * 400);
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
  return page;
}

const skip = !CHROME
  ? "Chrome not found"
  : !existsSync(new URL("../dist/index.html", import.meta.url)) || !existsSync(new URL("../build/server.mjs", import.meta.url))
    ? "build missing: run npm run build"
    : false;

test("narrowed /card: frozen skip photo, one gift on double-click, no in-card pet or photo switch", { skip, timeout: 600000 }, async (t) => {
  const repoRoot = process.cwd();
  const srvDir = mkdtempSync(join(tmpdir(), "furframe-r2-srv-"));
  for (const name of ["dist", "migrations", "build", "node_modules"]) symlinkSync(join(repoRoot, name), join(srvDir, name));
  const photos = [0, 1, 2].map((i) => join(srvDir, `pet_${i + 1}.jpg`));
  await sharp(join(repoRoot, "public/samples/labrador.jpg")).jpeg().toFile(photos[0]!);
  await sharp(join(repoRoot, "public/samples/puppy.jpg")).jpeg().toFile(photos[1]!);
  await sharp(join(repoRoot, "public/samples/kitten.jpg")).jpeg().toFile(photos[2]!);

  const server = spawn(process.execPath, [join(srvDir, "build/server.mjs")], {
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

  const go = async (path: string) => {
    await page.send("Page.navigate", { url: BASE + path });
    await page.waitFor("document.readyState === 'complete' && document.querySelector('h1')");
  };

  const openCard = async () => {
    await go("/start");
    await page.eval(`(() => {
      const input = document.getElementById("start-pet-name");
      input.value = "Milo";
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
    await page.waitFor("location.pathname === '/card' && document.getElementById('card-canvas') && document.getElementById('fund-submit') && document.getElementById('waiting-pet-name')");
  };

  try {
    await t.test("double-click records one gift and skip publishes the chosen photo", async () => {
      await openCard();
      assert.equal(await page.eval<boolean>("document.getElementById('next-waiting-pet') === null"), true);
      assert.equal(await page.eval<boolean>("document.getElementById('card-photo-switcher') === null"), true);
      assert.equal(await page.text("#card-start-over"), "Start over");

      await page.eval(`(() => {
        const origFetch = window.fetch.bind(window);
        window.__checkoutBodies = [];
        window.__cardPayloads = [];
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input.url;
          if (url.includes("/api/checkout") && init && typeof init.body === "string") {
            try { window.__checkoutBodies.push(JSON.parse(init.body)); } catch {}
          }
          if (url.includes("/api/cards") && init && typeof init.body === "string") {
            try { window.__cardPayloads.push(JSON.parse(init.body)); } catch {}
          }
          return origFetch(input, init);
        };
      })()`);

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
      const bodies = await page.eval<any[]>("window.__checkoutBodies");
      assert.equal(bodies.length, 1, "double-click must send one checkout");
      assert.equal(await page.eval<boolean>("document.getElementById('fundraising-form') === null"), true);

      await page.click("#card-start-over");
      await page.waitFor("location.pathname === '/start' && document.getElementById('start-continue')");
      await page.click("#start-continue");
      await page.waitFor("location.pathname === '/card' && document.getElementById('fund-skip')");
      await sleep(2100);
      await page.click("#fund-skip");
      await page.waitFor("document.getElementById('free-share-link') !== null && window.__cardPayloads.length >= 1", 15000);
      const payloads = await page.eval<any[]>("window.__cardPayloads");
      const skipCard = payloads[payloads.length - 1];
      // P2 (Codex 8130241672): Skip keeps the chosen waiting pet on the saved card (association, not a donation).
      const checkoutBodies = await page.eval<any[]>("window.__checkoutBodies");
      assert.equal(checkoutBodies.length, 1);
      assert.equal(typeof skipCard.waitingPetId, "string");
      assert.equal(skipCard.waitingPetId, checkoutBodies[0].waitingPetId, "skip card must keep the waiting pet chosen on /start");
      assert.ok(typeof skipCard.photoJpeg === "string" && skipCard.photoJpeg.startsWith("data:image/jpeg"));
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
