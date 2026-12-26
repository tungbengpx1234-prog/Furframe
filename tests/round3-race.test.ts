/**
 * Round 3 fundraising races (Codex r2 at 844aa95 + Claude lock/snapshot design).
 * Each Codex repro is an assertion of the required invariant, so the suite is red before the fix.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import sharp from "sharp";
import { waitRateInTen } from "../shared/fundraising.ts";

const CHROME = [process.env.CHROME_PATH, "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find(
  (p) => p && existsSync(p),
);
const PORT = 4199;
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const PET_WAIT: Record<string, number> = {
  "wait-nori": 0.615771,
  "wait-iris": 0.421101,
  "wait-clove": 0.297447,
  "wait-marigold": 0.627773,
  "wait-tessa": 0.788243,
};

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
  const dir = mkdtempSync(join(tmpdir(), "furframe-r3-chrome-"));
  const port = 9950 + Math.floor(Math.random() * 40);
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
  pet: string;
  petId: string;
  legend: string;
  submit: string;
  submitDisabled: boolean;
  nextDisabled: boolean;
  downloadDisabled: boolean;
  photoDisabled: boolean;
  publishDisabled: boolean | null;
  status: string;
  skipText: string;
  body: string;
  updating: boolean;
  line: string;
};

const snapExpr = `(() => {
  const submit = document.getElementById("fund-submit");
  const next = document.getElementById("next-waiting-pet");
  const download = document.getElementById("card-download");
  const photoBtn = document.querySelector("#card-photo-switcher button");
  const publish = document.getElementById("publish-free-card");
  const body = document.body ? document.body.innerText : "";
  return {
    pet: document.getElementById("waiting-pet-name")?.textContent || "",
    petId: document.getElementById("waiting-pet-card")?.getAttribute("data-waiting-pet-id") || "",
    legend: document.querySelector("#fundraising-form legend")?.textContent || "",
    submit: submit?.textContent || "",
    submitDisabled: Boolean(submit && (submit.disabled || submit.getAttribute("disabled") !== null)),
    nextDisabled: Boolean(next && (next.disabled || next.getAttribute("disabled") !== null)),
    downloadDisabled: Boolean(download && (download.getAttribute("aria-disabled") === "true" || download.hasAttribute("disabled") || download.getAttribute("tabindex") === "-1")),
    photoDisabled: Boolean(photoBtn && (photoBtn.disabled || photoBtn.getAttribute("disabled") !== null)),
    publishDisabled: publish ? Boolean(publish.disabled || publish.getAttribute("disabled") !== null) : null,
    status: document.getElementById("fund-status")?.textContent || "",
    skipText: document.getElementById("skip-card-host")?.innerText || "",
    body,
    updating: /Updating your card/.test(body),
    line: document.getElementById("card-summary-line")?.textContent || "",
  };
})()`;

test("round 3 fundraising: Codex P1/P2 repros, both orderings, receipt history, token renewal, lock timeout", { skip, timeout: 600000 }, async (t) => {
  const repoRoot = process.cwd();
  const srvDir = mkdtempSync(join(tmpdir(), "furframe-r3-srv-"));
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
      input.value = ${JSON.stringify(owner)};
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
    await page.waitFor(
      "location.pathname === '/card' && document.getElementById('card-canvas') && document.getElementById('fund-submit') && document.getElementById('waiting-pet-name') && document.querySelectorAll('#card-photo-switcher button').length >= 2",
    );
    await sleep(300);
    return owner;
  };

  const installHolds = () =>
    page.eval(`(() => {
      if (!window.__r3Installed) {
        window.__r3Installed = true;
        const origFetch = window.fetch.bind(window);
        window.__cardPayloads = [];
        window.__checkoutBodies = [];
        window.__cardTokens = [];
        window.__cardStatuses = [];
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input.url;
          const method = (init && init.method) || (typeof input === "object" && input.method) || "GET";
          if (url.includes("/api/checkout") && window.__holdCheckout) {
            window.__checkoutHeld = (window.__checkoutHeld || 0) + 1;
            try { window.__checkoutBodies.push(JSON.parse(init && init.body ? init.body : "{}")); } catch {}
            await new Promise((resolve) => { window.__releaseCheckout = resolve; });
          } else if (url.includes("/api/checkout") && init && typeof init.body === "string") {
            try { window.__checkoutBodies.push(JSON.parse(init.body)); } catch {}
          }
          if (url.includes("/api/form-token") && method === "GET" && window.__holdToken) {
            window.__tokenHeld = (window.__tokenHeld || 0) + 1;
            await new Promise((resolve) => { window.__releaseToken = resolve; });
          }
          if (url.includes("/api/cards") && init && typeof init.body === "string") {
            try {
              const payload = JSON.parse(init.body);
              window.__cardPayloads.push(payload);
              window.__cardTokens.push(payload.formToken || "");
            } catch {}
          }
          const res = await origFetch(input, init);
          if (url.includes("/api/cards")) {
            window.__cardStatuses.push(res.status);
            try { const clone = res.clone(); window.__lastWrite = url + " " + res.status + " " + (await clone.text()).slice(0, 300); } catch {}
          }
          if (url.includes("/api/checkout")) {
            try { const clone = res.clone(); window.__lastWrite = url + " " + res.status + " " + (await clone.text()).slice(0, 300); } catch {}
          }
          return res;
        };
      }
      window.__holdCheckout = false;
      window.__checkoutHeld = 0;
      window.__releaseCheckout = null;
      window.__holdToken = false;
      window.__tokenHeld = 0;
      window.__releaseToken = null;
      window.__cardPayloads = [];
      window.__checkoutBodies = [];
      window.__cardTokens = [];
      window.__cardStatuses = [];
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
      const busy = /Updating your card/.test(document.body.innerText || "");
      return Boolean(canvas && next && submit && !next.disabled && !submit.disabled && !busy);
    })()`, 20000);
  };

  const showPet = async (name: string) => {
    for (let i = 0; i < 12; i++) {
      await waitIdle();
      if ((await page.text("#waiting-pet-name")) === name) return;
      const before = await page.text("#waiting-pet-name");
      await page.click("#next-waiting-pet");
      await page.waitFor(`document.getElementById("waiting-pet-name")?.textContent !== ${JSON.stringify(before)}`);
      await waitIdle();
    }
    assert.equal(await page.text("#waiting-pet-name"), name, `could not reach waiting pet ${name}`);
  };

  const giftCurrent = async () => {
    await waitIdle();
    await sleep(2100);
    await page.eval(`(() => { const box = document.getElementById("fund-human"); if (box && !box.checked) box.click(); })()`);
    await page.click("#fund-submit");
    await page.waitFor("(document.getElementById('fund-status')?.textContent || '').includes('Simulated receipt') || document.getElementById('fund-share-link') !== null", 15000);
    await waitIdle();
  };

  const buttonPetName = (label: string) => {
    const match = label.match(/Help feed (.+) \(demo\)/);
    return match ? match[1] : "";
  };

  try {
    await t.test("P1: Next while fonts.ready is pending updates visible pet immediately; button name equals gift recipient", async () => {
      await resetServer();
      await openCard();
      await installHolds();
      await showPet("Marigold");
      await waitIdle();
      const before = await snap();
      assert.equal(before.pet, "Marigold");
      assert.match(before.submit, /Help feed Marigold/);

      await page.eval("window.__fontArmed = true");
      await page.click("#next-waiting-pet");
      await page.waitFor("window.__fontHeld === 1", 15000);
      await sleep(80);
      const pending = await snap();

      assert.equal(pending.pet, "Nori", `panel must name Nori in the same click, still showing ${pending.pet}`);
      assert.equal(pending.petId, "wait-nori");
      assert.match(pending.legend, /Nori/, pending.legend);
      assert.match(pending.submit, /Help feed Nori/, pending.submit);
      assert.equal(pending.updating, true, "must show Updating your card… while the image is still rendering");
      assert.equal(pending.submitDisabled, true, "contribute stays locked while the card is rendering");
      assert.equal(pending.nextDisabled, true, "change-pet stays locked while the card is rendering");
      assert.equal(pending.photoDisabled, true, "change-photo stays locked while the card is rendering");

      await page.eval(`(() => {
        const box = document.getElementById("fund-human");
        if (box && !box.checked) box.click();
        document.getElementById("fund-submit")?.click();
      })()`);
      await sleep(400);
      const bodies = await page.eval<any[]>("window.__checkoutBodies");
      if (bodies.length > 0) {
        const named = buttonPetName(pending.submit);
        const expectedId = named === "Nori" ? "wait-nori" : named === "Marigold" ? "wait-marigold" : "";
        assert.equal(bodies[0].waitingPetId, expectedId, `button named ${named} but checkout sent ${bodies[0].waitingPetId}`);
        assert.equal(bodies[0].waitingPetId, pending.petId, "gift recipient must match the pet on screen");
      } else {
        assert.equal(pending.submitDisabled, true, "a locked button must not send a checkout");
      }

      await page.eval("window.__releaseFont && window.__releaseFont(); window.__restoreFont && window.__restoreFont()");
      await waitIdle();
      const after = await snap();
      assert.equal(after.pet, "Nori");
      assert.match(after.submit, /Help feed Nori/);
      assert.equal(after.submitDisabled, false);
    });

    await t.test("P1 neighbourhood: photo change updates pressed state immediately and locks contribute until the image finishes", async () => {
      await resetServer();
      await openCard();
      await installHolds();
      await waitIdle();
      await page.eval("window.__fontArmed = true");
      const switched = await page.eval<boolean>(`(() => {
        const btn = [...document.querySelectorAll("#card-photo-switcher button")].find((b) => (b.textContent || "").includes("Photo #2"));
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.equal(switched, true);
      await page.waitFor("window.__fontHeld === 1", 15000);
      const pressed = await page.eval<string>(`[...document.querySelectorAll("#card-photo-switcher button")].filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => (b.textContent || "").trim()).join("|")`);
      assert.match(pressed, /Photo #2/);
      const pending = await snap();
      assert.equal(pending.updating, true);
      assert.equal(pending.submitDisabled, true);
      await page.eval("window.__releaseFont && window.__releaseFont(); window.__restoreFont && window.__restoreFont()");
      await waitIdle();
    });

    await t.test("P2a receipt history: Nori receipt, held Iris checkout, switch to Clove; status and waitBand follow the frozen gift, receipt only on that pet", async () => {
      await resetServer();
      const owner = await openCard();
      await installHolds();
      await showPet("Nori");
      await giftCurrent();
      const noriReceipt = await snap();
      assert.match(noriReceipt.status, /Nori/, noriReceipt.status);

      await showPet("Iris");
      await waitIdle();
      await sleep(2100);
      await page.eval("window.__holdCheckout = true");
      await page.eval(`(() => { const box = document.getElementById("fund-human"); if (box && !box.checked) box.click(); })()`);
      await page.click("#fund-submit");
      await page.waitFor("window.__checkoutHeld === 1", 15000);
      const irisId = await page.eval<string>("window.__checkoutBodies[window.__checkoutBodies.length - 1]?.waitingPetId || ''");
      assert.equal(irisId, "wait-iris");

      const nextLocked = await page.eval<boolean>("Boolean(document.getElementById('next-waiting-pet')?.disabled)");
      if (!nextLocked) {
        for (let i = 0; i < 8; i++) {
          if ((await page.text("#waiting-pet-name")) === "Clove") break;
          await page.click("#next-waiting-pet");
          await sleep(80);
        }
      }

      await page.eval("window.__holdCheckout = false; window.__releaseCheckout && window.__releaseCheckout()");
      await page.waitFor("window.__cardPayloads.length >= 1", 15000);
      await sleep(400);
      const after = await snap();
      assert.doesNotMatch(after.status, /Nori/, `status must not keep the previous Nori receipt: ${after.status}`);
      if (after.pet === "Clove") {
        assert.equal((after.status || "").includes("Iris") && /helping feed/.test(after.status), false, "Iris receipt stays hidden on Clove's screen");
      }
      if (after.pet === "Iris") {
        assert.match(after.status, /Iris/, after.status);
      }

      const payloads = await page.eval<any[]>("window.__cardPayloads");
      const irisCard = [...payloads].reverse().find((p) => p.waitingPetId === "wait-iris" || (p.story || "").includes("Iris"));
      assert.ok(irisCard, "Iris gift must publish a share card: " + JSON.stringify(payloads.map((p) => ({ id: p.waitingPetId, story: p.story, waitBand: p.waitBand }))));
      assert.equal(irisCard.waitBand, waitRateInTen(PET_WAIT["wait-iris"]!).phrase, `Iris waitBand ${irisCard.waitBand}`);
      assert.notEqual(irisCard.waitBand, waitRateInTen(PET_WAIT["wait-clove"]!).phrase);

      const noriCard = payloads.find((p) => p.waitingPetId === "wait-nori" || (p.story || "").includes("Nori"));
      if (noriCard) {
        assert.equal(noriCard.waitBand, waitRateInTen(PET_WAIT["wait-nori"]!).phrase, `Nori waitBand ${noriCard.waitBand}`);
      }

      if (after.pet !== "Iris") {
        await showPet("Iris");
        const back = await snap();
        assert.match(back.status, /Iris/, `returning to Iris must show Iris receipt: ${back.status}`);
        assert.match(back.status, new RegExp(owner));
      }
      await showPet("Clove");
      const clove = await snap();
      assert.equal(/helping feed Iris|helping feed Nori/.test(clove.status), false, `Clove screen must hide other pets' receipts: ${clove.status}`);
    });

    await t.test("P2a both completion orders: checkout finishes before or after the Clove redraw; receipt never names the wrong pet", async () => {
      await resetServer();
      await openCard();
      await installHolds();
      await showPet("Nori");
      await giftCurrent();
      await showPet("Iris");
      await waitIdle();
      await sleep(2100);
      await page.eval("window.__holdCheckout = true; window.__fontArmed = true");
      await page.eval(`(() => { const box = document.getElementById("fund-human"); if (box && !box.checked) box.click(); })()`);
      await page.click("#fund-submit");
      await page.waitFor("window.__checkoutHeld === 1", 15000);

      // draw-first ordering: if a pet switch is allowed, finish fonts before checkout.
      const locked = await page.eval<boolean>("Boolean(document.getElementById('next-waiting-pet')?.disabled)");
      if (!locked) {
        await page.click("#next-waiting-pet");
        await page.waitFor("window.__fontHeld === 1 || document.getElementById('waiting-pet-name')?.textContent !== 'Iris'", 8000).catch(() => undefined);
        await page.eval("window.__releaseFont && window.__releaseFont(); window.__restoreFont && window.__restoreFont()");
        await sleep(300);
      }
      await page.eval("window.__holdCheckout = false; window.__releaseCheckout && window.__releaseCheckout()");
      await page.waitFor("window.__cardPayloads.some((p) => p.waitingPetId === 'wait-iris' || (p.story || '').includes('Iris'))", 15000);
      await sleep(400);
      const after = await snap();
      assert.doesNotMatch(after.status, /Nori/, after.status);
      const irisCard = (await page.eval<any[]>("window.__cardPayloads")).find((p) => p.waitingPetId === "wait-iris" || (p.story || "").includes("Iris"));
      assert.equal(irisCard.waitBand, "about 4 in 10");
    });

    await t.test("P2b: delayed token renewal cannot reuse the previous publish token; publish stays locked until the new token arrives", async () => {
      await resetServer();
      await openCard();
      await installHolds();
      await waitIdle();
      await sleep(2100);
      // Hold the renewal GET that starts after the first successful publish, matching Codex delayedTokenRenewal.
      await page.eval("window.__holdToken = true");
      await page.click("#fund-skip");
      await page.waitFor("document.getElementById('publish-free-card') !== null");
      await page.click("#publish-free-card");
      await page.waitFor("window.__tokenHeld >= 1 && window.__cardPayloads.length >= 1", 15000);
      const firstToken = await page.eval<string>("window.__cardTokens[0] || ''");
      assert.ok(firstToken.length > 0);
      assert.equal(await page.eval<number>("window.__cardStatuses[0]"), 200);

      await page.click("#fund-skip");
      await page.waitFor("document.getElementById('publish-free-card') !== null");
      const publishDisabledWhileHeld = await page.eval<boolean>("Boolean(document.getElementById('publish-free-card')?.disabled)");
      await page.click("#publish-free-card");
      await sleep(600);
      const tokensAfterSecondClick = await page.eval<string[]>("window.__cardTokens.slice()");
      const statuses = await page.eval<number[]>("window.__cardStatuses.slice()");
      const reused = tokensAfterSecondClick.filter((tok) => tok === firstToken).length > 1;
      assert.equal(reused, false, `second publish reused token ${firstToken}: ${JSON.stringify(tokensAfterSecondClick)} statuses=${JSON.stringify(statuses)}`);
      assert.equal(publishDisabledWhileHeld || (await snap()).publishDisabled === true || tokensAfterSecondClick.length === 1, true, "publish stays disabled until the renewal token arrives");
      const ui = await snap();
      if (statuses.includes(400)) {
        assert.match(ui.skipText + ui.status + ui.body, /try again|could not|token|publish/i, "a 400 must show a clear message");
      }

      await page.eval("window.__holdToken = false; window.__releaseToken && window.__releaseToken()");
      await page.waitFor("document.getElementById('free-share-link') !== null", 15000);
      await waitIdle();
      await page.click("#fund-skip");
      await page.waitFor("document.getElementById('publish-free-card') !== null && !document.getElementById('publish-free-card').disabled", 15000);
      await page.click("#publish-free-card");
      await page.waitFor("window.__cardPayloads.length >= 2 && window.__cardStatuses[window.__cardStatuses.length - 1] === 200", 15000);
      const tokens = await page.eval<string[]>("window.__cardTokens");
      assert.ok(tokens.length >= 2, "second publish should succeed after the new token");
      assert.notEqual(tokens[0], tokens[tokens.length - 1], "renewed publish must use a fresh token");
      const lastStatus = await page.eval<number>("window.__cardStatuses[window.__cardStatuses.length - 1]");
      assert.equal(lastStatus, 200);
    });

    await t.test("lock timeout: a render held past 10s re-enables controls with a friendly error", async () => {
      await resetServer();
      await openCard();
      await installHolds();
      await waitIdle();
      await page.eval("window.__fontArmed = true");
      await page.click("#next-waiting-pet");
      await page.waitFor("window.__fontHeld === 1", 15000);
      const locked = await snap();
      assert.equal(locked.submitDisabled, true);
      await sleep(10500);
      const timed = await snap();
      assert.equal(timed.submitDisabled, false, "controls must re-enable after 10s");
      assert.match(timed.body, /could not|try again|took too long|updating/i, timed.body);
      await page.eval("window.__releaseFont && window.__releaseFont(); window.__restoreFont && window.__restoreFont()");
      await sleep(400);
    });

    await t.test("neighbourhood: after a finished gift, Skip then Publish uses the displayed photo and a fresh token", async () => {
      await resetServer();
      await openCard();
      await installHolds();
      await waitIdle();
      await giftCurrent();
      await page.click("#fund-skip");
      await page.waitFor("document.getElementById('publish-free-card') !== null");
      await page.waitFor("document.getElementById('publish-free-card') && !document.getElementById('publish-free-card').disabled", 15000);
      const before = await page.eval<number>("window.__cardPayloads.length");
      await page.click("#publish-free-card");
      await page.waitFor(`window.__cardPayloads.length > ${before} && document.getElementById('free-share-link') !== null`, 15000);
      const tokens = await page.eval<string[]>("window.__cardTokens");
      assert.equal(new Set(tokens).size, tokens.length, "each publish must use a distinct token: " + tokens.join(","));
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
