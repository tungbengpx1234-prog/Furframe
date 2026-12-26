/**
 * Unit tests for the P1 async score() race (issue #18).
 * A mock engine pauses at runWhatIfs so the test can mutate cover or listing
 * while scoring is in flight, then asserts the old result is never stamped
 * with the new state key or shown as fresh.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createServer, type ViteDevServer } from "vite";
import type { ListingInput, Prep } from "../shared/scoring.ts";
import type { Outlook, PhotoRead } from "../src/ml/engine.ts";
import type { App as AppClass, ScoreEngine } from "../src/app.ts";

const prep = JSON.parse(readFileSync(new URL("../public/models/preprocessing.json", import.meta.url), "utf8")) as Prep;

type Hold = {
  entered: Promise<void>;
  release: () => void;
  markEntered: () => void;
  wait: Promise<void>;
};

function createHold(): Hold {
  let release = () => undefined;
  let markEntered = () => undefined;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  return { entered, release, markEntered, wait };
}

function photoRead(appeal: number): PhotoRead {
  return {
    appeal,
    percentile: 50,
    flags: prep.image_models.flag_order.map(() => 0.1),
    pDog: 0.9,
    pCat: 0.02,
    petProb: 0.92,
    ms: 1,
    mode: "lite",
  };
}

function outlook(p30: number): Outlook {
  return {
    probs: [p30, 0.2, 0.2, 0.1, 0.1],
    p30raw: p30,
    p30,
    bandIndex: 1,
    bandLabel: "Likely within a week",
    expected: 7,
    textScore: 0,
    ms: 1,
  };
}

function installDom() {
  class FakeNode {
    tagName: string;
    children: FakeNode[] = [];
    attrs = new Map<string, string>();
    textContent = "";
    disabled = false;
    value = "";
    className = "";
    id = "";
    constructor(tag: string) {
      this.tagName = tag.toUpperCase();
    }
    addEventListener() {}
    append() {}
    replaceChildren() {}
    setAttribute(name: string, value: string) {
      this.attrs.set(name, value);
    }
    getAttribute(name: string) {
      return this.attrs.get(name) ?? null;
    }
    querySelector() {
      return null;
    }
    querySelectorAll() {
      return [];
    }
    closest() {
      return null;
    }
  }
  class HTMLElement extends FakeNode {}
  class HTMLButtonElement extends HTMLElement {}
  class HTMLInputElement extends HTMLElement {}
  class HTMLSelectElement extends HTMLElement {}
  class HTMLTextAreaElement extends HTMLElement {}
  class HTMLAnchorElement extends HTMLElement {}

  const g = globalThis as Record<string, unknown>;
  g.HTMLElement = HTMLElement;
  g.HTMLButtonElement = HTMLButtonElement;
  g.HTMLInputElement = HTMLInputElement;
  g.HTMLSelectElement = HTMLSelectElement;
  g.HTMLTextAreaElement = HTMLTextAreaElement;
  g.HTMLAnchorElement = HTMLAnchorElement;
  g.Node = FakeNode;
  g.sessionStorage = {
    getItem: () => null,
    setItem: () => undefined,
    removeItem: () => undefined,
  };
  g.location = { pathname: "/coach" };
  g.history = { pushState: () => undefined };
  g.window = {
    addEventListener: () => undefined,
    location: g.location,
  };
  g.document = {
    body: new HTMLElement("body"),
    activeElement: null,
    getElementById: () => null,
    querySelector: () => null,
    createElement: (tag: string) => new HTMLElement(tag),
    createTextNode: (text: string) => ({ textContent: text }),
  };
}

function fakePhoto(id: string, appeal: number) {
  const tensor = new Float32Array(4);
  tensor[0] = appeal;
  return {
    id,
    name: id,
    width: 800,
    height: 800,
    displayUrl: "",
    revoke: false,
    bitmap: {} as ImageBitmap,
    tensor,
  };
}

function listing(partial: Partial<ListingInput> = {}): ListingInput {
  return {
    name: "Before",
    species: 1,
    ageMonths: 12,
    breed1: 307,
    breed2: 0,
    gender: 1,
    color1: 2,
    color2: 0,
    color3: 0,
    size: 2,
    fur: 1,
    vaccinated: 3,
    dewormed: 3,
    sterilized: 3,
    health: 1,
    quantity: 1,
    fee: 37,
    state: 41326,
    videoAmt: 0,
    photoAmt: 1,
    description: "Friendly dog who likes walks and a calm home.",
    ...partial,
  };
}

type AppInternals = AppClass & {
  scoredKey: string | null;
  stateKey: () => string;
  freshResult: () => { coverId: string | null; appeal: number | null; outlook: { p30: number } } | null;
  isStale: () => boolean;
  makeCover: (index: number) => void;
};

let server: ViteDevServer;
let App: new (root: HTMLElement) => AppInternals;
let setScoreEngineForTests: (engine: ScoreEngine | null) => void;

function makeApp(): AppInternals {
  const root = { addEventListener() {}, querySelector: () => null } as unknown as HTMLElement;
  return new App(root);
}

function mockEngine(options: {
  hold?: Hold;
  p30For?: (listing: ListingInput) => number;
  failWhatIfs?: boolean;
}): ScoreEngine {
  return {
    loadPrep: async () => prep,
    scoreLite: async (tensor) => photoRead(tensor[0] ?? 0),
    scorePro: async (tensor) => ({ ...photoRead(tensor[0] ?? 0), mode: "pro" }),
    scoreAdoption: async (current) => outlook(options.p30For ? options.p30For(current) : 0.37),
    runWhatIfs: async () => {
      if (options.hold) {
        options.hold.markEntered();
        await options.hold.wait;
      }
      if (options.failWhatIfs) throw new Error("what-if failed");
      return [];
    },
  };
}

test.before(async () => {
  installDom();
  server = await createServer({
    configFile: new URL("../vite.config.ts", import.meta.url).pathname,
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "error",
  });
  const mod = (await server.ssrLoadModule("/src/app.ts")) as {
    App: new (root: HTMLElement) => AppInternals;
    setScoreEngineForTests: (engine: ScoreEngine | null) => void;
  };
  App = mod.App;
  setScoreEngineForTests = mod.setScoreEngineForTests;
});

test.after(async () => {
  setScoreEngineForTests?.(null);
  await server?.close();
});

test.afterEach(() => {
  setScoreEngineForTests(null);
  delete (globalThis as { __furframeScoreHold?: unknown }).__furframeScoreHold;
});

test("score() without mid-flight edits stays fresh for the scored cover and listing", async () => {
  const app = makeApp();
  app.photos = [fakePhoto("old-red", 91), fakePhoto("new-blue", 12)] as AppInternals["photos"];
  app.cover = 0;
  app.listing = listing({ name: "Before", fee: 37 });
  setScoreEngineForTests(mockEngine({ p30For: (current) => (current.fee === 37 ? 0.37 : 0.88) }));

  await app.score();

  assert.equal(app.busy, false);
  assert.equal(app.result?.coverId, "old-red");
  assert.equal(app.result?.appeal, 91);
  assert.equal(app.result?.outlook.p30, 0.37);
  assert.equal(app.freshResult()?.appeal, 91);
  assert.equal(app.isStale(), false);
  assert.equal(app.scoredKey, app.stateKey());
});

test("Case 1: Make cover during await runWhatIfs does not stamp the old score onto the new cover", async () => {
  const app = makeApp();
  app.photos = [fakePhoto("old-red", 91), fakePhoto("new-blue", 12)] as AppInternals["photos"];
  app.cover = 0;
  app.listing = listing();
  const hold = createHold();
  setScoreEngineForTests(mockEngine({ hold }));

  const pending = app.score();
  await hold.entered;
  assert.equal(app.busy, true);
  app.makeCover(1);
  assert.equal(app.photos[app.cover]?.id, "new-blue");
  hold.release();
  await pending;

  assert.equal(app.busy, false, "loading flag must clear after the in-flight pass");
  assert.equal(app.photos[app.cover]?.id, "new-blue");
  assert.notEqual(app.scoredKey, app.stateKey(), "old result must not be stamped with the new cover key");
  assert.equal(app.freshResult(), null, "old-red=91 must not be treated as fresh for new-blue");
  assert.equal(app.isStale(), true);
  assert.notEqual(
    Boolean(app.result?.coverId === "new-blue" && app.result?.appeal === 91 && app.freshResult()),
    true,
  );
  if (app.result) {
    assert.equal(app.result.coverId, "old-red");
    assert.equal(app.result.appeal, 91);
  }

  // Rescoring the new cover produces that cover's own score and is fresh.
  setScoreEngineForTests(mockEngine({}));
  await app.score();
  assert.equal(app.result?.coverId, "new-blue");
  assert.equal(app.result?.appeal, 12);
  assert.equal(app.freshResult()?.appeal, 12);
  assert.equal(app.scoredKey, app.stateKey());
  assert.equal(app.busy, false);
});

test("Case 2: listing edit during await does not stamp the old p30 onto After/fee88", async () => {
  const app = makeApp();
  app.photos = [fakePhoto("cover", 40)] as AppInternals["photos"];
  app.cover = 0;
  app.listing = listing({ name: "Before", fee: 37 });
  const hold = createHold();
  setScoreEngineForTests(
    mockEngine({
      hold,
      p30For: (current) => (current.name === "Before" && current.fee === 37 ? 0.37 : 0.88),
    }),
  );

  const pending = app.score();
  await hold.entered;
  app.listing = listing({ name: "After", fee: 88 });
  hold.release();
  await pending;

  assert.equal(app.busy, false);
  assert.equal(app.listing.name, "After");
  assert.equal(app.listing.fee, 88);
  assert.notEqual(app.scoredKey, app.stateKey(), "old result must not be stamped with the After/fee88 key");
  assert.equal(app.freshResult(), null, "Before/fee37 p30=0.37 must not be fresh for After/fee88");
  assert.equal(app.isStale(), true);
  if (app.result) {
    assert.equal(app.result.outlook.p30, 0.37);
  }
  assert.equal(
    Boolean(app.listing.name === "After" && app.listing.fee === 88 && app.result?.outlook.p30 === 0.37 && app.freshResult()),
    false,
  );

  setScoreEngineForTests(
    mockEngine({
      p30For: (current) => (current.name === "Before" && current.fee === 37 ? 0.37 : 0.88),
    }),
  );
  await app.score();
  assert.equal(app.result?.outlook.p30, 0.88);
  assert.equal(app.freshResult()?.outlook.p30, 0.88);
  assert.equal(app.scoredKey, app.stateKey());
});

test("a scoring error after a mid-flight edit still clears busy and does not attach the new key", async () => {
  const app = makeApp();
  app.photos = [fakePhoto("old-red", 91), fakePhoto("new-blue", 12)] as AppInternals["photos"];
  app.cover = 0;
  app.listing = listing();
  const hold = createHold();
  setScoreEngineForTests(mockEngine({ hold, failWhatIfs: true }));

  const pending = app.score();
  await hold.entered;
  app.makeCover(1);
  hold.release();
  await pending;

  assert.equal(app.busy, false);
  assert.equal(app.freshResult(), null);
  assert.notEqual(app.scoredKey, app.stateKey());
  assert.match(app.status, /what-if failed|try again/);
});
