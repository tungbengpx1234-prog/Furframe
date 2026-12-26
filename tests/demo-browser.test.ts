/**
 * Browser checks for the demo fixes (Issue #18): P1 stale cover score, P2 card accessibility,
 * P3 focus after a Judges sample, P2 model cache retry, and P2 sample load/decode failure.
 * Drives the installed Chrome over the DevTools protocol. Skips when Chrome is not installed.
 * Run `npm run build` first; the test serves ./dist with `vite preview`.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const CHROME = [process.env.CHROME_PATH, "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find(
  (path) => path && existsSync(path),
);
const PORT = 4189;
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

  /** Click a button or link whose trimmed text equals `text`. */
  async clickText(text: string, selector = "button, a") {
    const ok = await this.eval<boolean>(`(() => {
      const node = [...document.querySelectorAll(${JSON.stringify(selector)})].find((n) => (n.textContent || "").trim() === ${JSON.stringify(text)});
      if (!node) return false;
      node.click();
      return true;
    })()`);
    assert.ok(ok, `No element with text "${text}"`);
  }

  async pressEnterOn(text: string) {
    const ok = await this.eval<boolean>(`(() => {
      const node = [...document.querySelectorAll("button")].find((n) => (n.textContent || "").trim() === ${JSON.stringify(text)});
      if (!node) return false;
      node.focus();
      return document.activeElement === node;
    })()`);
    assert.ok(ok, `Could not focus "${text}"`);
    for (const type of ["keyDown", "keyUp"]) {
      await this.send("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: type === "keyDown" ? "\r" : undefined });
    }
  }

  scored() {
    return this.waitFor(
      "/Scored on this device|try again/.test(document.getElementById('coach-status')?.textContent || '') && !document.getElementById('score-button')?.disabled",
      120000,
    );
  }

  /**
   * Setup helper: wait for scoring to settle and, if a model download failed (headless Chrome
   * occasionally cancels a download), press Score again. Returns the final status text.
   */
  async scoredWithRetry(attempts = 4): Promise<string> {
    let status = "";
    for (let i = 0; i < attempts; i++) {
      await this.scored();
      status = (await this.text("#coach-status")) || "";
      if (/Scored on this device/.test(status)) return status;
      await this.clickText("Score on this device");
      await sleep(200);
    }
    await this.scored();
    return (await this.text("#coach-status")) || "";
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

  private intercept: { part: string; left: number; mode: "fail" | "garbage"; seen: number } | null = null;
  private interceptInstalled = false;

  /** Fail the next `times` requests whose URL contains `part`, then let them through. */
  async failRequests(part: string, times: number, mode: "fail" | "garbage" = "fail") {
    const rule = { part, left: times, mode, seen: 0 };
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
          if (active.mode === "fail") void this.send("Fetch.failRequest", { requestId, errorReason: "Failed" }).catch(() => undefined);
          else
            void this.send("Fetch.fulfillRequest", {
              requestId,
              responseCode: 200,
              responseHeaders: [{ name: "Content-Type", value: "image/jpeg" }],
              body: Buffer.from("not an image").toString("base64"),
            }).catch(() => undefined);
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
  const dir = mkdtempSync(join(tmpdir(), "furframe-chrome-"));
  const port = 9300 + Math.floor(Math.random() * 500);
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
  // The service worker caches /samples and /models, which would hide simulated network failures.
  await page.send("Network.enable");
  await page.send("Network.setBypassServiceWorker", { bypass: true });
  return page;
}

const skip = !CHROME ? "Chrome not found" : !existsSync(new URL("../dist/index.html", import.meta.url)) ? "dist missing: run npm run build" : false;

test("demo fixes: P1 stale cover, P2 card accessibility, P3 focus, cache retry, sample failure", { skip, timeout: 600000 }, async (t) => {
  const server = spawn("npx", ["vite", "preview", "--host", "127.0.0.1", "--port", String(PORT), "--strictPort"], {
    cwd: new URL("..", import.meta.url).pathname,
    stdio: "ignore",
    detached: true,
  });
  let chrome: { proc: ChildProcess; port: number; dir: string } | null = null;
  try {
    for (let i = 0; i < 80; i++) {
      try {
        if ((await fetch(BASE + "/")).ok) break;
      } catch {
        /* not ready */
      }
      await sleep(250);
    }
    chrome = await launchChrome();

    await t.test("(a) P1: changing the cover detaches the old score; rescoring shows the new cover's score", async () => {
      const page = await newPage(chrome!.port);
      await page.goto("/judges");
      await page.clickText("Score Labrador portrait");
      await page.waitFor("location.pathname === '/coach'");
      assert.match(await page.scoredWithRetry(), /Scored on this device/);
      const labAppeal = Number(await page.text("#appeal-value"));
      const labP30 = await page.text("#adoption-p30");
      assert.ok(Number.isFinite(labAppeal));

      await page.clickText("Coach", "a");
      await page.waitFor("document.querySelector('#photo-strip')");
      await page.clickText("Not a pet");
      await page.waitFor("document.querySelectorAll('#photo-strip figure').length === 2");
      const made = await page.eval<boolean>(`(() => {
        const fig = [...document.querySelectorAll('#photo-strip figure')].find((f) => f.querySelector('img')?.alt === 'Not a pet');
        const button = [...(fig?.querySelectorAll('button') || [])].find((b) => b.textContent === 'Make cover');
        button?.click();
        return Boolean(button);
      })()`);
      assert.ok(made, "Make cover button for Not a pet");
      assert.equal(await page.attr("#photo-strip figure img", "alt"), "Not a pet");

      const results = (await page.text("#results")) || "";
      assert.equal(await page.eval("document.querySelector('#appeal-value') === null"), true, "old appeal must not be shown");
      assert.match(results, /changed after the last score/);
      assert.match(results, /cover photo/);

      await page.clickText("Card", "a");
      await page.waitFor("document.querySelector('#card-canvas')");
      const label = (await page.attr("#card-canvas", "aria-label")) || "";
      const summary = (await page.text("#card-summary")) || "";
      for (const old of [`Appeal ${labAppeal.toFixed(0)}`, `${labP30} chance within 30 days`, "Labrador who loves people"]) {
        assert.ok(!label.includes(old), `stale card label still has "${old}": ${label}`);
        assert.ok(!summary.includes(old), `stale card summary still has "${old}": ${summary}`);
      }
      assert.match(label, /Not scored/);
      assert.equal(await page.text("#card-summary-appeal"), "Not scored");
      assert.equal(await page.eval("document.querySelector('#card-stale') !== null"), true);

      // Rescore: the card now shows the Eiffel cover's own result.
      await page.clickText("Coach", "a");
      await page.waitFor("document.querySelector('#score-button')");
      await page.clickText("Score on this device");
      assert.match(await page.scoredWithRetry(), /Scored on this device/);
      const newAppeal = Number(await page.text("#appeal-value"));
      assert.notEqual(newAppeal.toFixed(0), labAppeal.toFixed(0));
      await page.clickText("Card", "a");
      await page.waitFor("document.querySelector('#card-canvas')");
      const label2 = (await page.attr("#card-canvas", "aria-label")) || "";
      assert.ok(label2.includes(`Appeal ${newAppeal.toFixed(0)}`), label2);
      assert.equal(await page.eval("document.querySelector('#card-stale') === null"), true);

      // (b) accessibility of the card preview
      assert.equal(await page.attr("#card-canvas", "role"), "img");
      for (const id of ["name", "appeal", "chance", "wait", "story"]) {
        const value = ((await page.text(`#card-summary-${id}`)) || "").trim();
        assert.ok(value && label2.includes(value), `summary ${id}="${value}" missing from label: ${label2}`);
      }
      const warning = ((await page.text("#card-warning")) || "").trim();
      assert.ok(warning.length > 0, "Eiffel cover should carry the pet-check warning");
      assert.ok(label2.includes(warning), "warning missing from canvas label");
      await page.send("Accessibility.enable");
      const ax = await page.send("Accessibility.getFullAXTree");
      const img = ax.nodes.find((n: any) => n.role?.value === "image" && String(n.name?.value || "").startsWith("Adoption card"));
      assert.ok(img, "AX tree should expose the card canvas as an image with its description");
      assert.ok(String(img.name.value).includes(`Appeal ${newAppeal.toFixed(0)}`));

      // Listing edit also detaches the score.
      await page.clickText("Coach", "a");
      await page.waitFor("document.querySelector('#description')");
      await page.eval(`(() => {
        const area = document.querySelector('#description');
        area.value = 'Edited after scoring, with enough words to be a normal description here.';
        area.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      assert.match((await page.text("#results")) || "", /listing changed after the last score/);
      page.close();
    });

    await t.test("(c) P3: activating a Judges sample with Enter moves focus to the Coach heading", async () => {
      const page = await newPage(chrome!.port);
      await page.goto("/judges");
      await page.pressEnterOn("Score Not a pet");
      await page.waitFor("location.pathname === '/coach'");
      await page.scored();
      await sleep(300);
      const active = await page.eval<{ tag: string; text: string }>("({ tag: document.activeElement?.tagName, text: document.activeElement?.textContent })");
      assert.equal(active.tag, "H1");
      assert.equal(active.text, "Coach");
      page.close();
    });

    await t.test("(d) P2: a failed model/preprocessing load is retried on the next Score without reloading", async () => {
      const page = await newPage(chrome!.port);
      await page.goto("/coach");
      const prepSeen = await page.failRequests("/models/", 2);
      await page.clickText("Labrador portrait");
      await page.waitFor("document.querySelectorAll('#photo-strip figure').length === 1");
      await page.clickText("Score on this device");
      await page.scored();
      assert.match((await page.text("#coach-status")) || "", /try again/);
      assert.equal(await page.eval("document.querySelector('#appeal-value') === null"), true);
      for (let attempt = 0; attempt < 3 && !/Scored on this device/.test((await page.text("#coach-status")) || ""); attempt++) {
        await page.clickText("Score on this device");
        await page.scored();
      }
      assert.ok(prepSeen() >= 1, "the simulated failure should have been hit");
      assert.match((await page.text("#coach-status")) || "", /Scored on this device/);
      assert.ok(Number.isFinite(Number(await page.text("#appeal-value"))));
      page.close();
    });

    await t.test("(d) P2: sample network/decode failure keeps URL and UI consistent and explains recovery", async () => {
      const page = await newPage(chrome!.port);
      await page.goto("/judges");
      await page.clickText("Score Labrador portrait");
      await page.waitFor("location.pathname === '/coach'");
      assert.match(await page.scoredWithRetry(), /Scored on this device/);
      // In-app navigation keeps the scored Labrador in memory (a full reload would drop photos).
      await page.clickText("Judges", "nav a");
      await page.waitFor("location.pathname === '/judges'");
      await page.failRequests("/samples/eiffel.jpg", 1);
      await page.clickText("Score Not a pet");
      await page.waitFor("/Could not load the sample/.test(document.getElementById('app-status')?.textContent || '')", 15000);
      assert.equal(await page.path(), "/judges");
      assert.equal(await page.text("h1"), "For judges");
      assert.match((await page.text("#app-status")) || "", /Nothing was changed.*retry/);
      // Previous Labrador photo is untouched.
      await page.clickText("Coach", "nav a");
      await sleep(1000);
      await page.waitFor("location.pathname === '/coach' && document.querySelector('#photo-strip figure img')");
      assert.equal(await page.attr("#photo-strip figure img", "alt"), "Labrador portrait");

      // Retry succeeds once the network is back.
      await page.clickText("Judges", "a");
      await page.waitFor("location.pathname === '/judges'");
      await page.clickText("Score Not a pet");
      await page.waitFor("location.pathname === '/coach'");
      assert.match(await page.scoredWithRetry(), /Scored on this device/);
      assert.equal(await page.attr("#photo-strip figure img", "alt"), "Not a pet");

      // Decode failure when adding a sample on the coach keeps the existing photos.
      await page.failRequests("/samples/cat.jpg", 1, "garbage");
      const before = await page.eval<number>("document.querySelectorAll('#photo-strip figure').length");
      await page.clickText("Tabby cat");
      await page.waitFor("/Could not load the sample/.test(document.getElementById('app-status')?.textContent || '')", 15000);
      assert.equal(await page.eval<number>("document.querySelectorAll('#photo-strip figure').length"), before);
      assert.equal(await page.path(), "/coach");
      page.close();
    });

    await t.test("(e) P1 async: Make cover during runWhatIfs does not show the old score as fresh", async () => {
      const page = await newPage(chrome!.port);
      await page.goto("/coach");
      await page.clickText("Labrador portrait");
      await page.waitFor("document.querySelectorAll('#photo-strip figure').length === 1");
      await page.clickText("Not a pet");
      await page.waitFor("document.querySelectorAll('#photo-strip figure').length === 2");
      await page.eval(`(() => {
        window.__raceHold = { ready: false };
        window.__raceHold.entered = new Promise((resolve) => { window.__raceHold.mark = resolve; });
        window.__raceHold.wait = new Promise((resolve) => { window.__raceHold.release = resolve; });
        window.__furframeScoreHold = async (stage) => {
          if (stage !== "runWhatIfs") return;
          window.__raceHold.ready = true;
          window.__raceHold.mark();
          await window.__raceHold.wait;
        };
      })()`);
      await page.clickText("Score on this device");
      await page.waitFor("window.__raceHold && window.__raceHold.ready === true", 120000);
      const made = await page.eval<boolean>(`(() => {
        const fig = [...document.querySelectorAll('#photo-strip figure')].find((f) => f.querySelector('img')?.alt === 'Not a pet');
        const button = [...(fig?.querySelectorAll('button') || [])].find((b) => b.textContent === 'Make cover');
        button?.click();
        return Boolean(button);
      })()`);
      assert.ok(made, "Make cover during in-flight scoring");
      assert.equal(await page.attr("#photo-strip figure img", "alt"), "Not a pet");
      await page.eval("window.__raceHold.release()");
      await page.waitFor(
        "!document.getElementById('score-button')?.disabled && /changed after the last score|listing changed|Score again|try again/.test((document.getElementById('coach-status')?.textContent || '') + (document.getElementById('results')?.textContent || ''))",
        120000,
      );
      assert.equal(await page.eval("document.querySelector('#appeal-value') === null"), true, "old appeal must not be shown as fresh");
      assert.match((await page.text("#results")) || "", /changed after the last score|cover photo/);
      await page.clickText("Card", "a");
      await page.waitFor("document.querySelector('#card-canvas')");
      assert.equal(await page.text("#card-summary-appeal"), "Not scored");
      assert.equal(await page.eval("document.querySelector('#card-stale') !== null"), true);
      page.close();
    });

    await t.test("(f) P1 async: listing edit during runWhatIfs does not show the old p30 as fresh", async () => {
      const page = await newPage(chrome!.port);
      await page.goto("/coach");
      await page.clickText("Labrador portrait");
      await page.waitFor("document.querySelectorAll('#photo-strip figure').length === 1");
      await page.eval(`(() => {
        const name = document.querySelector('#pet-name');
        const fee = document.querySelector('#fee');
        name.value = 'Before';
        fee.value = '37';
        name.dispatchEvent(new Event('input', { bubbles: true }));
        fee.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await page.eval(`(() => {
        window.__raceHold = { ready: false };
        window.__raceHold.entered = new Promise((resolve) => { window.__raceHold.mark = resolve; });
        window.__raceHold.wait = new Promise((resolve) => { window.__raceHold.release = resolve; });
        window.__furframeScoreHold = async (stage) => {
          if (stage !== "runWhatIfs") return;
          window.__raceHold.ready = true;
          window.__raceHold.mark();
          await window.__raceHold.wait;
        };
      })()`);
      await page.clickText("Score on this device");
      await page.waitFor("window.__raceHold && window.__raceHold.ready === true", 120000);
      await page.eval(`(() => {
        const name = document.querySelector('#pet-name');
        const fee = document.querySelector('#fee');
        name.value = 'After';
        fee.value = '88';
        name.dispatchEvent(new Event('input', { bubbles: true }));
        fee.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await page.eval("window.__raceHold.release()");
      await page.waitFor(
        "!document.getElementById('score-button')?.disabled && /listing changed|changed after the last score|Score again|try again/.test((document.getElementById('coach-status')?.textContent || '') + (document.getElementById('results')?.textContent || ''))",
        120000,
      );
      assert.equal(await page.eval("document.querySelector('#adoption-p30') === null"), true, "old 30-day chance must not be shown as fresh");
      assert.match((await page.text("#results")) || "", /listing changed after the last score|changed after the last score/);
      const name = await page.eval<string>("document.querySelector('#pet-name')?.value || ''");
      const fee = await page.eval<string>("document.querySelector('#fee')?.value || ''");
      assert.equal(name, "After");
      assert.equal(fee, "88");
      await page.clickText("Card", "a");
      await page.waitFor("document.querySelector('#card-canvas')");
      const summary = (await page.text("#card-summary")) || "";
      assert.equal(await page.text("#card-summary-name"), "After");
      assert.equal(await page.text("#card-summary-appeal"), "Not scored");
      assert.ok(!/chance within 30 days/.test(summary) || /not scored/i.test(summary), summary);
      assert.equal(await page.eval("document.querySelector('#card-stale') !== null"), true);
      page.close();
    });
  } finally {
    chrome?.proc.kill();
    // vite preview is a child of npx; stop the whole process group.
    try {
      if (server.pid) process.kill(-server.pid, "SIGTERM");
    } catch {
      server.kill();
    }
    if (chrome) {
      await sleep(500);
      try {
        rmSync(chrome.dir, { recursive: true, force: true });
      } catch {
        /* Chrome may still be writing its profile while exiting. */
      }
    }
  }
});
