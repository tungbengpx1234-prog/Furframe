/**
 * P2 (Codex 8130241672): a card saved by Skip, or published after a held gift, must keep the
 * chosen waiting pet so the recipient can still donate from the shared card.
 *
 * Real journey on local Worker + D1 and headless Chrome at 390x844 (no renderer fixture):
 *   /start -> sample photos -> Continue to card -> "Skip and get my card"
 *   -> GET /api/cards/:id (saved card) -> open /c/:id as the recipient
 *   -> recipient double-clicks "Help feed" (existing checkout) -> receipt
 *   -> capped checkout on the same pet through the existing /api/checkout
 * Held: the sender submits a gift that the server holds (honeypot) -> saved card keeps the pet,
 *   neutral "met ... still waiting" sentence, totals unchanged.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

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

function findSqlite(dir: string): string | null {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      const found = findSqlite(p);
      if (found) return found;
    } else if (name.endsWith(".sqlite") && name !== "metadata.sqlite" && p.includes("miniflare-D1DatabaseObject")) {
      return p;
    }
  }
  return null;
}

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
        if (await this.eval("Boolean(" + expression + ")")) return;
      } catch {
        /* navigating */
      }
      await sleep(150);
    }
    throw new Error("Timed out waiting for: " + expression);
  }
  close() {
    this.ws.close();
  }
}

type LedgerCounts = { cards: number; donations: number; unflaggedDonations: number; flaggedDonations: number };

test(
  "P2 real journey 390px Worker + D1: Skip card keeps the waiting pet, recipient donates through checkout to a receipt; held gift card keeps the pet without adding money",
  { skip: !CHROME },
  async () => {
    const port = 8796;
    const baseUrl = "http://127.0.0.1:" + port;
    const persistDir = mkdtempSync(join(tmpdir(), "furframe-p2-skip-d1-"));
    const chromeProfile = mkdtempSync(join(tmpdir(), "furframe-p2-skip-chrome-"));
    const debugPort = 9246;
    const evidenceDir = process.env.FURFRAME_EVIDENCE_DIR || "";
    const journey: Record<string, unknown> = { viewport: "390x844", steps: [] as unknown[] };
    const steps = journey.steps as unknown[];

    const wranglerProc: ChildProcess = spawn(
      process.platform === "win32" ? "npx.cmd" : "npx",
      [
        "wrangler", "dev", "--local", "--port", String(port), "--ip", "127.0.0.1",
        "--persist-to", persistDir,
        "--var", "TURNSTILE_SITE_KEY:1x00000000000000000000AA",
        "--var", "TURNSTILE_SECRET:1x0000000000000000000000000000000AA",
      ],
      { stdio: ["ignore", "pipe", "pipe"], detached: true },
    );

    let chromeProc: ChildProcess | null = null;
    let page: CdpPage | null = null;

    const ledgerCounts = (): LedgerCounts => {
      const file = findSqlite(persistDir);
      assert.ok(file, "Local D1 sqlite file not found under " + persistDir);
      const db = new DatabaseSync(file!, { readOnly: true });
      try {
        const row = db
          .prepare(
            "select sum(kind = 'card') as cards, sum(kind = 'donation') as donations," +
              " sum(kind = 'donation' and flagged = 0) as unflagged, sum(kind = 'donation' and flagged = 1) as flagged from ledger",
          )
          .get() as Record<string, number | null>;
        return {
          cards: Number(row.cards ?? 0),
          donations: Number(row.donations ?? 0),
          unflaggedDonations: Number(row.unflagged ?? 0),
          flaggedDonations: Number(row.flagged ?? 0),
        };
      } finally {
        db.close();
      }
    };
    const cardRow = (id: string) => {
      const file = findSqlite(persistDir)!;
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        return db.prepare("select kind, story, waiting_pet_id, flagged, amount_cents from ledger where id = ?").get(id) as Record<string, unknown>;
      } finally {
        db.close();
      }
    };

    const hdrs = { origin: baseUrl, "content-type": "application/json" };
    const getCard = async (id: string) => {
      const r = await fetch(baseUrl + "/api/cards/" + id);
      assert.equal(r.status, 200, "GET saved card " + id);
      return (await r.json()) as {
        id: string;
        pet_name: string;
        story: string;
        waiting_pet_id: string | null;
        waiting_pet: { id: string; name: string; funded_cents: number; goal_cents: number; remaining_cents: number } | null;
      };
    };
    const posts = () =>
      page!.eval<{ path: string; method: string; body: any }[]>(
        "(window.__p2posts || []).map((p) => ({ path: p.path, method: p.method, body: p.body }))",
      );

    const goToCardForm = async (petName: string) => {
      await page!.send("Page.navigate", { url: baseUrl + "/start" });
      await page!.waitFor("document.getElementById('start-try-samples') !== null");
      await page!.eval("document.getElementById('start-try-samples').click()");
      await page!.waitFor("document.querySelectorAll('#start-grid figure').length >= 2 && document.getElementById('start-continue') && !document.getElementById('start-continue').disabled", 60000);
      await page!.eval(
        "(() => { const i = document.getElementById('start-pet-name'); i.value = " + JSON.stringify(petName) + "; i.dispatchEvent(new Event('input', { bubbles: true })); })()",
      );
      await page!.eval("document.getElementById('start-continue').click()");
      await page!.waitFor("document.getElementById('fund-skip') !== null && document.getElementById('fundraising-form') !== null", 60000);
      return page!.eval<string>("document.getElementById('fundraising-form').getAttribute('data-waiting-pet-id') || ''");
    };

    const shareView = () =>
      page!.eval<{
        scrollY: number; vw: number; vh: number; title: string; relation: string; relationNeutral: boolean;
        waitingPanel: boolean; waitingPanelPet: string; donateButton: boolean; donateText: string; helping: number; text: string;
        submit: { top: number; bottom: number } | null;
      }>(
        "(() => { const rel = document.getElementById('share-helping-line'); const panel = document.getElementById('share-waiting-pet');" +
          " const btn = document.getElementById('fund-submit'); const r = btn ? btn.getBoundingClientRect() : null; const text = document.body.innerText;" +
          " return { scrollY: window.scrollY, vw: window.innerWidth, vh: window.innerHeight," +
          " title: document.querySelector('h1')?.textContent?.trim() || '', relation: rel?.textContent?.trim() || ''," +
          " relationNeutral: rel ? rel.classList.contains('share-relation-neutral') : false," +
          " waitingPanel: Boolean(panel), waitingPanelPet: panel?.getAttribute('data-waiting-pet-id') || ''," +
          " donateButton: Boolean(btn), donateText: btn?.textContent?.trim() || '', helping: text.split('helping feed').length - 1, text," +
          " submit: r ? { top: r.top, bottom: r.bottom } : null }; })()",
      );

    try {
      const readyDeadline = Date.now() + 40000;
      while (Date.now() < readyDeadline) {
        try {
          const r = await fetch(baseUrl + "/api/health");
          if (r.ok) break;
        } catch {
          /* booting */
        }
        await sleep(300);
      }
      assert.equal((await fetch(baseUrl + "/api/health")).status, 200, "Local Worker + D1 did not start");

      chromeProc = spawn(
        CHROME!,
        [
          "--remote-debugging-port=" + debugPort,
          "--user-data-dir=" + chromeProfile,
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
          const list = (await fetch("http://127.0.0.1:" + debugPort + "/json/list").then((r) => r.json())) as { type: string; webSocketDebuggerUrl?: string }[];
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
      await page.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
      await page.send("Page.addScriptToEvaluateOnNewDocument", {
        source:
          "window.turnstile = { render: (_el, opts) => { setTimeout(() => opts.callback('test-turnstile-token'), 30); return 'mock-widget-1'; }, remove: () => {} };" +
          "window.__p2posts = [];" +
          "(() => { const orig = window.fetch; window.fetch = function (input, init) { try { const url = typeof input === 'string' ? input : (input && input.url) || String(input);" +
          " const method = ((init && init.method) || (input && input.method) || 'GET').toUpperCase();" +
          " if (method === 'POST') { let body = null; try { body = JSON.parse(init && init.body); } catch (e) { body = null; }" +
          " window.__p2posts.push({ path: new URL(url, location.href).pathname, method, body }); } } catch (e) {} return orig.apply(this, arguments); }; })();",
      });

      // ---------- Journey 1: sender creates the card with Skip ----------
      const before = ledgerCounts();
      const chosenPetId = await goToCardForm("Mochi");
      assert.ok(chosenPetId, "Card form must show the chosen waiting pet id");
      await page.eval("window.__p2posts = []");
      await page.eval("document.getElementById('fund-skip').click()");
      await page.waitFor("document.getElementById('free-share-link') !== null");
      const skipPath = await page.eval<string>("document.getElementById('free-share-link').getAttribute('href') || ''");
      const skipPosts = await posts();
      const skipCardPosts = skipPosts.filter((p) => p.path === "/api/cards");
      const skipCheckouts = skipPosts.filter((p) => p.path === "/api/checkout");
      const skipId = skipPath.replace(/^\/c\//, "");
      const afterSkip = ledgerCounts();
      steps.push({ step: "skip", chosenPetId, skipPath, posts: skipPosts, ledgerBefore: before, ledgerAfterSkip: afterSkip });
      assert.equal(skipCheckouts.length, 0, "Skip must send 0 checkout requests");
      assert.equal(skipCardPosts.length, 1, "Skip must send exactly 1 card POST");
      assert.equal(skipCardPosts[0]!.body?.waitingPetId, chosenPetId, "Skip card POST must keep the chosen waiting pet");
      assert.equal(afterSkip.donations, before.donations, "Skip must record 0 donations");
      assert.equal(afterSkip.cards, before.cards + 1, "Skip saves exactly one card");

      // ---------- GET the saved card ----------
      const saved = await getCard(skipId);
      const savedRow = cardRow(skipId);
      steps.push({ step: "get-saved-skip-card", saved: { ...saved, photo: undefined }, row: savedRow });
      assert.equal(saved.waiting_pet_id, chosenPetId, "Saved Skip card must keep waiting_pet_id");
      assert.ok(saved.waiting_pet && saved.waiting_pet.id === chosenPetId, "Saved Skip card GET must return the waiting pet");
      const waitingName = saved.waiting_pet!.name;
      assert.equal(saved.story, "Mochi met " + waitingName + ", who is still waiting.");
      const fundedAfterSkip = saved.waiting_pet!.funded_cents;

      // ---------- Recipient opens the shared card ----------
      await page.send("Page.navigate", { url: baseUrl + skipPath });
      await page.waitFor("document.getElementById('share-helping-line') !== null || document.getElementById('share-make-one') !== null");
      await sleep(400);
      const view = await shareView();
      steps.push({ step: "recipient-opens-skip-card", view: { ...view, text: undefined } });
      if (evidenceDir) {
        mkdirSync(evidenceDir, { recursive: true });
        const shot = await page.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
        writeFileSync(join(evidenceDir, "06-skip-card-neutral-390x844.png"), Buffer.from(shot.data, "base64"));
        writeFileSync(join(evidenceDir, "06-skip-card-neutral-390x844.json"), JSON.stringify({ ...view, text: undefined }, null, 2) + "\n");
      }
      assert.equal(view.vw, 390);
      assert.equal(view.vh, 844);
      assert.equal(view.waitingPanel, true, "Saved Skip card must show the waiting-pet panel");
      assert.equal(view.waitingPanelPet, chosenPetId);
      assert.equal(view.donateButton, true, "Saved Skip card must offer the recipient donate button");
      assert.equal(view.relation, "Mochi met " + waitingName + ", who is still waiting.");
      assert.equal(view.helping, 0, "Skip card must not say 'helping feed'");

      // ---------- Recipient donates through the existing checkout, double click ----------
      await sleep(2200);
      await page.eval("window.__p2posts = []");
      await page.eval("(() => { const b = document.getElementById('fund-submit'); b.click(); b.click(); })()");
      await page.waitFor("(document.getElementById('fund-status')?.textContent || '').includes('Simulated receipt recorded')");
      const receiptText = await page.eval<string>("document.getElementById('fund-status').textContent.trim()");
      const donatePosts = await posts();
      const recipientCheckouts = donatePosts.filter((p) => p.path === "/api/checkout");
      const afterDonate = await getCard(skipId);
      const afterDonateCounts = ledgerCounts();
      steps.push({ step: "recipient-double-click-donate", receiptText, posts: donatePosts, funded: afterDonate.waiting_pet?.funded_cents, ledger: afterDonateCounts });
      assert.equal(recipientCheckouts.length, 1, "Double click must send exactly one checkout");
      assert.equal(recipientCheckouts[0]!.body?.waitingPetId, chosenPetId);
      assert.equal(receiptText.includes("held out of the totals"), false, "Recipient gift must be recorded, not held: " + receiptText);
      assert.equal(afterDonate.waiting_pet!.funded_cents, fundedAfterSkip + 300, "Recipient $3 gift recorded once");
      assert.equal(afterDonateCounts.unflaggedDonations, afterSkip.unflaggedDonations + 1);

      // After the recipient gift, reloading the Skip card still shows the neutral sentence for the sender's card.
      await page.send("Page.navigate", { url: baseUrl + skipPath });
      await page.waitFor("document.getElementById('share-helping-line') !== null");
      const reloadView = await shareView();
      steps.push({ step: "reload-skip-card-after-recipient-gift", relation: reloadView.relation, helping: reloadView.helping });
      assert.equal(reloadView.relation, "Mochi met " + waitingName + ", who is still waiting.");
      assert.equal(reloadView.helping, 0);

      // ---------- Cap through the existing checkout on the same pet ----------
      const remaining = afterDonate.waiting_pet!.remaining_cents;
      const goal = afterDonate.waiting_pet!.goal_cents;
      const tokRes = await fetch(baseUrl + "/api/form-token", { headers: hdrs });
      const tok = ((await tokRes.json()) as { id: string }).id;
      await sleep(2200);
      const capRes = await fetch(baseUrl + "/api/checkout", {
        method: "POST",
        headers: hdrs,
        body: JSON.stringify({
          kind: "donation", rescueId: "raintree", petName: "Cap check", displayName: "Cap", waitingPetId: chosenPetId,
          amountCents: remaining + 500, turnstileToken: "test-token", formToken: tok, idempotencyKey: "p2-skip-cap-1",
        }),
      });
      const capBody = (await capRes.json()) as { ok: boolean; held?: boolean; amountCents: number; fundedCents: number; remainingCents: number };
      const capReplay = await fetch(baseUrl + "/api/checkout", {
        method: "POST",
        headers: hdrs,
        body: JSON.stringify({
          kind: "donation", rescueId: "raintree", petName: "Cap check", displayName: "Cap", waitingPetId: chosenPetId,
          amountCents: remaining + 500, turnstileToken: "test-token", formToken: "unused", idempotencyKey: "p2-skip-cap-1",
        }),
      });
      const capReplayBody = (await capReplay.json()) as { fundedCents: number; amountCents: number };
      const afterCap = await getCard(skipId);
      steps.push({ step: "cap", remainingBefore: remaining, status: capRes.status, capBody, replayStatus: capReplay.status, capReplayBody, fundedAfter: afterCap.waiting_pet?.funded_cents });
      assert.equal(capRes.status, 200);
      assert.equal(capBody.held ?? false, false);
      assert.equal(capBody.amountCents, remaining, "Checkout must cap at the remaining amount");
      assert.equal(capBody.fundedCents, goal);
      assert.equal(capReplay.status, 200);
      assert.equal(capReplayBody.fundedCents, goal, "Replay of the capped checkout must not add money");
      assert.equal(afterCap.waiting_pet!.funded_cents, goal);

      // ---------- Journey 2: held gift card keeps the waiting pet without adding money ----------
      const beforeHeld = ledgerCounts();
      const heldPetId = await goToCardForm("Mochi");
      const petsRes = (await fetch(baseUrl + "/api/waiting-pets").then((r) => r.json())) as { pets: { id: string; fundedCents: number }[] };
      const heldPetFundedBefore = petsRes.pets.find((p) => p.id === heldPetId)?.fundedCents ?? -1;
      await page.eval("window.__p2posts = []");
      // The client waits until the form token is older than 2 s, so "too fast" cannot be triggered from the UI.
      // Fill the hidden honeypot instead: the server then holds the gift (reason "honeypot").
      await sleep(2200);
      await page.eval("(() => { const hp = document.querySelector('#fundraising-form input[autocomplete=off]'); if (hp) { hp.value = 'https://example.invalid'; } const h = document.getElementById('fund-human'); if (h && !h.checked) h.click(); document.getElementById('fundraising-form').requestSubmit(); })()");
      await page.waitFor("document.getElementById('fund-status') !== null && (document.getElementById('fund-share-link') !== null || document.getElementById('fund-retry-card') !== null)", 30000);
      const heldReceipt = await page.eval<string>("document.getElementById('fund-status').textContent.trim()");
      const heldPath = await page.eval<string>("document.getElementById('fund-share-link')?.getAttribute('href') || ''");
      const heldPosts = await posts();
      const heldId = heldPath.replace(/^\/c\//, "");
      const afterHeld = ledgerCounts();
      const heldSaved = heldId ? await getCard(heldId) : null;
      const heldRow = heldId ? cardRow(heldId) : null;
      steps.push({ step: "held-gift", heldPetId, heldReceipt, heldPath, posts: heldPosts, ledgerBefore: beforeHeld, ledgerAfter: afterHeld, saved: heldSaved, row: heldRow, heldPetFundedBefore });
      assert.equal(heldReceipt.includes("held out of the totals"), true, "Expected the gift to be held: " + heldReceipt);
      assert.ok(heldPath, "Held gift must still publish a share card");
      const heldCardPosts = heldPosts.filter((p) => p.path === "/api/cards");
      assert.equal(heldCardPosts.length, 1);
      assert.equal(heldCardPosts[0]!.body?.waitingPetId, heldPetId, "Held gift card POST must keep the chosen waiting pet");
      assert.equal(heldSaved!.waiting_pet_id, heldPetId, "Saved held card must keep waiting_pet_id");
      assert.ok(heldSaved!.waiting_pet && heldSaved!.waiting_pet.id === heldPetId);
      assert.equal(afterHeld.unflaggedDonations, beforeHeld.unflaggedDonations, "Held gift must not add an unflagged donation");
      assert.equal(heldSaved!.waiting_pet!.funded_cents, heldPetFundedBefore, "Held gift must not increase the pet total");

      await page.send("Page.navigate", { url: baseUrl + heldPath });
      await page.waitFor("document.getElementById('share-helping-line') !== null || document.getElementById('share-make-one') !== null || document.getElementById('share-fully-funded') !== null");
      await sleep(400);
      const heldView = await shareView();
      steps.push({ step: "recipient-opens-held-card", view: { ...heldView, text: undefined } });
      const heldName = heldSaved!.waiting_pet!.name;
      assert.equal(heldView.waitingPanel, true, "Saved held card must show the waiting-pet panel");
      assert.equal(heldView.relation, "Mochi met " + heldName + ", who is still waiting.");
      assert.equal(heldView.helping, 0, "Held card must not say 'helping feed'");
      journey.pass = true;
    } catch (error) {
      journey.pass = false;
      journey.error = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      if (evidenceDir) {
        mkdirSync(evidenceDir, { recursive: true });
        writeFileSync(join(evidenceDir, "p2-skip-held-journey.json"), JSON.stringify(journey, null, 2) + "\n");
      }
      page?.close();
      killTree(chromeProc);
      killTree(wranglerProc);
      await sleep(300);
      rmSync(persistDir, { recursive: true, force: true });
      rmSync(chromeProfile, { recursive: true, force: true });
    }
  },
);
