/**
 * Codex round-3 P1 amount lock (issue #18 comment 8103721811):
 * one Help feed click at $3 / 300 cents must stay 300 even if the amount
 * control is changed to $15 / 1500 while a form-token GET is still in flight.
 *
 * These cases are red on 844aa95 / a3c2ae3 because submit awaits the token
 * before reading the amount. After the /card narrowing they must stay green.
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
const PORT = 4201;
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
  const dir = mkdtempSync(join(tmpdir(), "furframe-narrow-chrome-"));
  const port = 9600 + Math.floor(Math.random() * 300);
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
  await page.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      const origFetch = window.fetch.bind(window);
      window.__checkoutBodies = [];
      window.__tokenGets = 0;
      window.__failTokenGets = 0;
      window.__holdToken = false;
      window.__tokenHeld = 0;
      window.__releaseToken = null;
      window.__tokenWaiters = [];
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input.url;
        const method = (init && init.method) || (typeof input === "object" && input.method) || "GET";
        if (url.includes("/api/form-token") && method === "GET") {
          window.__tokenGets += 1;
          if (window.__failTokenGets > 0) {
            window.__failTokenGets -= 1;
            return new Response(JSON.stringify({ error: "fixture token failure" }), { status: 500, headers: { "content-type": "application/json" } });
          }
          if (window.__holdToken) {
            window.__tokenHeld = (window.__tokenHeld || 0) + 1;
            await new Promise((resolve) => { window.__tokenWaiters.push(resolve); });
          }
        }
        if (url.includes("/api/checkout") && init && typeof init.body === "string") {
          try { window.__checkoutBodies.push(JSON.parse(init.body)); } catch {}
        }
        return origFetch(input, init);
      };
    })();`,
  });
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

test("Codex $3/$15 amount freeze: Help feed click keeps 300 cents", { skip, timeout: 600000 }, async (t) => {
  const repoRoot = process.cwd();
  const srvDir = mkdtempSync(join(tmpdir(), "furframe-narrow-srv-"));
  for (const name of ["dist", "migrations", "build", "node_modules"]) symlinkSync(join(repoRoot, name), join(srvDir, name));
  const photos = [0, 1].map((i) => join(srvDir, `pet_${i + 1}.jpg`));
  await sharp(join(repoRoot, "public/samples/labrador.jpg")).jpeg().toFile(photos[0]!);
  await sharp(join(repoRoot, "public/samples/puppy.jpg")).jpeg().toFile(photos[1]!);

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

  const pickWaitingPet = async (name: string) => {
    for (let i = 0; i < 12; i++) {
      const current =
        (await page.text("#start-waiting-pet-name")) ||
        (await page.text("#waiting-pet-name")) ||
        "";
      if (current === name) return;
      if (await page.eval<boolean>("document.getElementById('start-next-waiting-pet') !== null")) {
        await page.click("#start-next-waiting-pet");
      } else if (await page.eval<boolean>("document.getElementById('next-waiting-pet') !== null")) {
        await page.click("#next-waiting-pet");
        await page.waitFor(`document.getElementById("waiting-pet-name")?.textContent !== ${JSON.stringify(current)}`);
      } else {
        break;
      }
      await sleep(80);
    }
    const shown = (await page.text("#start-waiting-pet-name")) || (await page.text("#waiting-pet-name"));
    assert.equal(shown, name, `could not reach waiting pet ${name}, showing ${shown}`);
  };

  const openCard = async (opts?: { failInitialTokens?: boolean }) => {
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
    if (await page.eval<boolean>("document.getElementById('start-next-waiting-pet') !== null")) {
      await page.waitFor("document.getElementById('start-waiting-pet-name') !== null");
      await pickWaitingPet("Tessa");
    }
    if (opts?.failInitialTokens) {
      await page.eval("window.__failTokenGets = 2");
    }
    await page.click("#start-continue");
    await page.waitFor(
      "location.pathname === '/card' && document.getElementById('card-canvas') && document.getElementById('fund-submit') && document.getElementById('waiting-pet-name')",
    );
    await pickWaitingPet("Tessa");
    await sleep(300);
  };

  const selectAmount = (cents: string) =>
    page.eval(`(() => {
      const radio = document.querySelector(${JSON.stringify(`input[name='fund-amt'][value='${cents}']`)});
      if (!radio) return false;
      radio.checked = true;
      radio.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    })()`);

  try {
    await t.test("pending token retry: click at $3, change radio to $15, checkout stays 300 cents", async () => {
      await resetServer();
      await openCard({ failInitialTokens: true });
      await page.waitFor(
        "/Could not start form|Try again|HTTP 500|fixture token/.test(document.getElementById('fund-status')?.textContent || document.getElementById('card-form')?.innerText || '') || document.getElementById('fund-retry') !== null || document.getElementById('fundraising-form') !== null",
        15000,
      );
      assert.equal(await page.text("#waiting-pet-name"), "Tessa");
      assert.equal(await selectAmount("300"), true);
      await sleep(2100);
      await page.eval(`(() => { const box = document.getElementById("fund-human"); if (box && !box.checked) box.click(); })()`);
      await page.eval("window.__holdToken = true; window.__failTokenGets = 0");
      await page.click("#fund-submit");
      await page.waitFor("window.__tokenHeld >= 1 || (window.__checkoutBodies && window.__checkoutBodies.length > 0)", 15000);
      const formStillThere = await page.eval<boolean>("document.getElementById('fundraising-form') !== null");
      if (formStillThere) {
        await selectAmount("1500");
        const changed = await page.eval<string>("document.querySelector(\"input[name='fund-amt']:checked\")?.value || ''");
        assert.equal(changed, "1500", "Codex repro changes the radio to $15 while the token GET is held");
      } else {
        const sending = await page.eval<string>("document.getElementById('card-form')?.innerText || document.body.innerText");
        assert.match(sending, /Sending \$3 to feed Tessa/, sending);
        assert.equal(await page.eval<boolean>("document.querySelector(\"input[name='fund-amt']\") === null"), true, "form must be gone so the amount cannot change");
      }
      await page.eval("window.__holdToken = false; (window.__tokenWaiters || []).splice(0).forEach((resolve) => resolve());");
      await page.waitFor("window.__checkoutBodies.length >= 1", 15000);
      const bodies = await page.eval<any[]>("window.__checkoutBodies");
      assert.equal(bodies.length, 1, "exactly one checkout from the single Help feed click");
      assert.equal(bodies[0].waitingPetId, "wait-tessa");
      assert.equal(bodies[0].amountCents, 300, `click was $3 / 300 cents but checkout sent ${bodies[0].amountCents}`);
    });

    await t.test("token already ready: click at $3 keeps 300 cents", async () => {
      await resetServer();
      await openCard();
      await page.waitFor("document.getElementById('fund-submit') !== null");
      assert.equal(await page.text("#waiting-pet-name"), "Tessa");
      assert.equal(await selectAmount("300"), true);
      await sleep(2100);
      await page.eval(`(() => { const box = document.getElementById("fund-human"); if (box && !box.checked) box.click(); })()`);
      await page.click("#fund-submit");
      await page.waitFor("window.__checkoutBodies.length >= 1", 15000);
      const bodies = await page.eval<any[]>("window.__checkoutBodies");
      assert.equal(bodies[0].waitingPetId, "wait-tessa");
      assert.equal(bodies[0].amountCents, 300, `token-ready control must keep 300, got ${bodies[0].amountCents}`);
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
