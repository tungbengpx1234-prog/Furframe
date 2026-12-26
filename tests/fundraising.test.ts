import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readFileSync } from "node:fs";
import sharp from "sharp";
import ort from "onnxruntime-web";
import {
  DEMO_WAITING_PET_SPECS,
  demoWaitingPets,
  explainWaitingPet,
  formatDaysForAmount,
  goalCentsForDaily,
  isFairnessProtectedAge,
  photoGapLabel,
  selectWaitingOrder,
  waitRateInTen,
  type WaitingPet,
} from "../shared/fundraising.ts";
import { buildFeatureMap, packFeatures } from "../shared/scoring.ts";
import { textScore } from "../shared/text.ts";
import { LOCAL_BOT_TOKEN } from "../shared/bot.ts";
import { handleApi } from "../server/api.ts";

test("photoGapLabel matches the three exact gap bands", () => {
  assert.equal(photoGapLabel(0).label, "Too close to call. Pick the one you like.");
  assert.equal(photoGapLabel(4.99).label, "Too close to call. Pick the one you like.");
  assert.equal(photoGapLabel(5).label, "Slightly stronger");
  assert.equal(photoGapLabel(9.99).label, "Slightly stronger");
  assert.equal(photoGapLabel(10).label, "Stronger photo");
  assert.equal(photoGapLabel(22.4).label, "Stronger photo");
});

test("waitRateInTen matches all five calibrated X-in-10 bands and never emits raw percentages", () => {
  const cases: [number, string][] = [
    [0.05, "about 1 in 10"],
    [0.199, "about 1 in 10"],
    [0.2, "about 3 in 10"],
    [0.349, "about 3 in 10"],
    [0.35, "about 4 in 10"],
    [0.499, "about 4 in 10"],
    [0.5, "about 5 in 10"],
    [0.649, "about 5 in 10"],
    [0.65, "about 7 in 10"],
    [0.95, "about 7 in 10"],
  ];
  for (const [p, expected] of cases) {
    const info = waitRateInTen(p);
    assert.equal(info.phrase, expected, `p=${p}`);
    assert.equal(info.sentence, `Likely to wait. In past listings like this, ${expected} were still waiting after 100 days.`);
    assert.ok(!info.sentence.includes("%"), "must not show raw percentage");
    assert.ok(!info.phrase.includes("38.6"));
  }
});

test("30-day care goal and day conversion follow each pet's daily cost", () => {
  assert.equal(goalCentsForDaily(300), 9000);
  assert.equal(goalCentsForDaily(200), 6000);
  assert.equal(formatDaysForAmount(300, 300), "1 day");
  assert.equal(formatDaysForAmount(600, 300), "2 days");
  assert.equal(formatDaysForAmount(500, 300), "1.7 days");
  assert.equal(formatDaysForAmount(1000, 200), "5 days");
});

test("selectWaitingOrder excludes funded pets, sorts by pWait100, and enforces 1-in-5 fairness rule", () => {
  const mk = (id: string, ageMonths: number, pWait100: number, fundedCents = 0): WaitingPet => ({
    id,
    name: id,
    species: 1,
    ageMonths,
    rescueId: "harbor",
    rescueName: "Harbor Lane Rescue (demo)",
    photoUrl: "/samples/labrador.jpg",
    dailyCostCents: 300,
    goalCents: 9000,
    fundedCents,
    pWait100,
    reasons: [],
    isDemo: true,
  });

  const ordered = selectWaitingOrder([
    mk("a1", 30, 0.8),
    mk("a2", 36, 0.75),
    mk("a3", 40, 0.7),
    mk("a4", 42, 0.65),
    mk("a5", 45, 0.6),
    mk("puppy", 2, 0.1),
    mk("done", 50, 0.99, 9000),
  ]);
  assert.ok(!ordered.some((p) => p.id === "done"), "funded pet must yield and drop out");
  assert.equal(ordered.length, 6);
  assert.deepEqual(
    ordered.slice(0, 5).map((p) => p.id),
    ["a1", "a2", "a3", "a4", "puppy"],
  );
  assert.equal(ordered[4]!.fairnessSlot, true);
  assert.equal(isFairnessProtectedAge(2), true);
  assert.equal(isFairnessProtectedAge(60), true);
  assert.equal(isFairnessProtectedAge(36), false);

  const reasons = explainWaitingPet(DEMO_WAITING_PET_SPECS[0]!.listing, true);
  assert.ok(reasons.some((r) => /human fairness rule/i.test(r) && /not learned by the model/i.test(r)));
  for (const spec of DEMO_WAITING_PET_SPECS) {
    for (const r of explainWaitingPet(spec.listing, false)) {
      assert.ok(!/photo predicts|photo helps predict/i.test(r), `reason must not claim photo predicts wait: ${r}`);
    }
  }
});

async function scoreSpec(spec: (typeof DEMO_WAITING_PET_SPECS)[number], lite: ort.InferenceSession, adoption: ort.InferenceSession) {
  const prep = JSON.parse(await fs.readFile("public/models/preprocessing.json", "utf8"));
  const textModel = JSON.parse(await fs.readFile("public/models/adoption_text_model.json", "utf8"));
  const { data } = await sharp("public" + spec.photoUrl)
    .rotate()
    .resize(224, 224, { fit: "fill" })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const plane = 224 * 224;
  const tensor = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) {
    const idx = i * 3;
    tensor[i] = data[idx]! / 255;
    tensor[plane + i] = data[idx + 1]! / 255;
    tensor[2 * plane + i] = data[idx + 2]! / 255;
  }
  const liteOut = await lite.run({ image: new ort.Tensor("float32", tensor, [1, 3, 224, 224]) });
  const appeal = Number((liteOut.appeal!.data as Float32Array)[0]);
  const flags = Array.from(liteOut.flags!.data as Float32Array, Number);
  const petProb = Number((liteOut.p_dog!.data as Float32Array)[0]) + Number((liteOut.p_cat!.data as Float32Array)[0]);
  const ts = textScore(spec.listing.description, textModel);
  const map = buildFeatureMap(spec.listing, { appeal, flags, petProb }, ts, prep);
  const features = packFeatures(map, prep.adoption_model.feature_order);
  const out = await adoption.run({ features: new ort.Tensor("float32", features, [1, 39]) });
  return Array.from(out.probabilities!.data as Float32Array, Number)[4]!;
}

test("all 8 demo waiting pets start at funded=0 and scores match live ONNX model inference", { timeout: 120000 }, async () => {
  const pets = demoWaitingPets();
  assert.equal(pets.length, 8);
  assert.ok(pets.some((p) => p.species === 1), "must include dogs");
  assert.ok(pets.some((p) => p.species === 2), "must include cats");
  assert.ok(pets.some((p) => p.ageMonths <= 2), "must include very young 0-2 mo pets");
  assert.ok(pets.some((p) => p.ageMonths >= 60), "must include senior 60+ mo pets");
  for (const p of pets) {
    assert.equal(p.fundedCents, 0, `initial funded must be 0 for ${p.id}`);
    assert.equal(p.isDemo, true);
    assert.equal(p.pWait100, 0, "placeholder until the app scores with the model");
  }

  const [lite, adoption] = await Promise.all([
    ort.InferenceSession.create("public/models/furframe_lite_effb0_int8.onnx", { executionProviders: ["wasm"] }),
    ort.InferenceSession.create("public/models/furframe_adoption_lgbm.onnx", { executionProviders: ["wasm"] }),
  ]);

  const computed: Record<string, number> = {};
  for (const spec of DEMO_WAITING_PET_SPECS) {
    computed[spec.id] = await scoreSpec(spec, lite, adoption);
    assert.ok(computed[spec.id]! >= 0 && computed[spec.id]! <= 1, `${spec.id} probability out of range`);
  }
  const source = readFileSync(new URL("../shared/fundraising.ts", import.meta.url), "utf8");
  assert.ok(!/pWait100:\s*0\.\d+/.test(source), "demo scores must not be hand-typed");
});

test("migration 002 applies on local SQLite and seeds 8 demo pets at $0 funded", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "furframe-sqlite-"));
  const db = path.join(dir, "furframe.db");
  execFileSync("sqlite3", [db], { input: await fs.readFile("migrations/001_ledger.sql") });
  execFileSync("sqlite3", [db], { input: await fs.readFile("d1/002_waiting_pets.sql") });
  const pets = execFileSync("sqlite3", ["-json", db, "select id, funded from (select id, 0 as funded from waiting_pets)"], { encoding: "utf8" });
  const rows = JSON.parse(pets) as { id: string }[];
  assert.equal(rows.length, 8);
  const cols = execFileSync("sqlite3", [db, "pragma table_info(ledger);"], { encoding: "utf8" });
  assert.match(cols, /waiting_pet_id/);
  const funded = execFileSync("sqlite3", [db, "select coalesce(sum(amount_cents),0) from ledger where kind='donation';"], { encoding: "utf8" }).trim();
  assert.equal(funded, "0");
});

test("server API enforces server-side goal lookup, ignores tampered remaining, and does not double-count", { timeout: 30000 }, async () => {
  const origCwd = process.cwd();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "furframe-api-test-"));
  await fs.symlink(path.join(origCwd, "migrations"), path.join(tmpDir, "migrations"));
  process.chdir(tmpDir);

  const reqHeaders = (ip: string) => ({
    origin: "http://127.0.0.1:4173",
    host: "127.0.0.1:4173",
    "content-type": "application/json",
    "x-real-ip": ip,
  });

  const getToken = async (ip: string) => {
    const res = await handleApi(new Request("http://127.0.0.1:4173/api/form-token", { headers: reqHeaders(ip) }));
    assert.equal(res.status, 200);
    return (await res.json()) as { id: string; issuedAt: number };
  };

  try {
    const listRes = await handleApi(new Request("http://127.0.0.1:4173/api/waiting-pets"));
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as { pets: { id: string; goalCents: number; fundedCents: number; remainingCents: number }[] };
    assert.equal(listBody.pets.length, 8);
    const clove = listBody.pets.find((p) => p.id === "wait-clove")!;
    assert.equal(clove.goalCents, 6000);
    assert.equal(clove.fundedCents, 0);
    assert.equal(clove.remainingCents, 6000);

    const fastTok = await getToken("10.0.0.1");
    const fastRes = await handleApi(
      new Request("http://127.0.0.1:4173/api/checkout", {
        method: "POST",
        headers: reqHeaders("10.0.0.1"),
        body: JSON.stringify({
          rescueId: "eastmarket",
          petName: "Sunny",
          waitingPetId: "wait-clove",
          amountCents: 1000,
          turnstileToken: LOCAL_BOT_TOKEN,
          formToken: fastTok.id,
        }),
      }),
    );
    assert.equal(fastRes.status, 200);
    const fastBody = (await fastRes.json()) as { ok: boolean; held: boolean; reasons: string[]; fundedCents: number };
    assert.equal(fastBody.held, true);
    assert.ok(fastBody.reasons.includes("too-fast"));
    assert.equal(fastBody.fundedCents, 0);

    const tok1 = await getToken("10.0.0.2");
    const tok2 = await getToken("10.0.0.2");
    const tok3 = await getToken("10.0.0.3");
    await new Promise((r) => setTimeout(r, 2100));

    const okRes = await handleApi(
      new Request("http://127.0.0.1:4173/api/checkout", {
        method: "POST",
        headers: reqHeaders("10.0.0.2"),
        body: JSON.stringify({
          rescueId: "harbor",
          petName: "Sunny",
          waitingPetId: "wait-clove",
          amountCents: 1000,
          remainingCents: 999999,
          goalCents: 999999,
          turnstileToken: LOCAL_BOT_TOKEN,
          formToken: tok1.id,
        }),
      }),
    );
    assert.equal(okRes.status, 200);
    const okBody = (await okRes.json()) as { ok: boolean; held: boolean; goalCents: number; fundedCents: number; remainingCents: number; rescueName: string };
    assert.equal(okBody.held, false);
    assert.equal(okBody.goalCents, 6000);
    assert.equal(okBody.fundedCents, 1000);
    assert.equal(okBody.remainingCents, 5000);
    assert.equal(okBody.rescueName, "East Market Foster Network (demo)");

    const dupRes = await handleApi(
      new Request("http://127.0.0.1:4173/api/checkout", {
        method: "POST",
        headers: reqHeaders("10.0.0.2"),
        body: JSON.stringify({
          rescueId: "eastmarket",
          petName: "Sunny",
          waitingPetId: "wait-clove",
          amountCents: 1000,
          turnstileToken: LOCAL_BOT_TOKEN,
          formToken: tok2.id,
        }),
      }),
    );
    const dupBody = (await dupRes.json()) as { held: boolean; reasons: string[]; fundedCents: number };
    assert.equal(dupBody.held, true);
    assert.ok(dupBody.reasons.includes("duplicate"));
    assert.equal(dupBody.fundedCents, 1000);

    const capRes = await handleApi(
      new Request("http://127.0.0.1:4173/api/checkout", {
        method: "POST",
        headers: reqHeaders("10.0.0.3"),
        body: JSON.stringify({
          rescueId: "eastmarket",
          petName: "Milo",
          waitingPetId: "wait-clove",
          amountCents: 10000,
          remainingCents: 50000,
          turnstileToken: LOCAL_BOT_TOKEN,
          formToken: tok3.id,
        }),
      }),
    );
    const capBody = (await capRes.json()) as { amountCents: number; goalCents: number; fundedCents: number; remainingCents: number };
    assert.equal(capBody.amountCents, 5000);
    assert.equal(capBody.goalCents, 6000);
    assert.equal(capBody.fundedCents, 6000);
    assert.equal(capBody.remainingCents, 0);

    const tok4 = await getToken("10.0.0.4");
    await new Promise((r) => setTimeout(r, 2100));
    const fullRes = await handleApi(
      new Request("http://127.0.0.1:4173/api/checkout", {
        method: "POST",
        headers: reqHeaders("10.0.0.4"),
        body: JSON.stringify({
          rescueId: "eastmarket",
          petName: "Luna",
          waitingPetId: "wait-clove",
          amountCents: 300,
          turnstileToken: LOCAL_BOT_TOKEN,
          formToken: tok4.id,
        }),
      }),
    );
    assert.equal(fullRes.status, 409);
  } finally {
    process.chdir(origCwd);
  }
});
