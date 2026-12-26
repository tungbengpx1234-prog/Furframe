import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import ort from "onnxruntime-web";
import {
  DEFAULT_DAILY_COST_CENTS,
  DEMO_WAITING_PET_SPECS,
  FAIRNESS_SLOT_SENTENCE,
  demoWaitingPets,
  donationPresetLabel,
  explainWaitingPet,
  formatDaysForAmount,
  goalCentsForDaily,
  isFairnessProtectedAge,
  photoGapLabel,
  selectWaitingOrder,
  waitRateInTen,
  waitRateSentence,
  type WaitingPet,
} from "../shared/fundraising.ts";
import { buildFeatureMap, packFeatures } from "../shared/scoring.ts";
import { textScore } from "../shared/text.ts";
import { LOCAL_BOT_TOKEN } from "../shared/bot.ts";
import { handleApi } from "../server/api.ts";

test("photoGapLabel matches the three exact gap bands from THIET_KE_LUONG.md", () => {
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
    const opening =
      p >= 0.5 ? "Likely to wait. " : p >= 0.35 ? "May wait longer than most. " : "";
    assert.equal(
      info.sentence,
      `${opening}In past listings like this, ${expected} were still waiting after 100 days.`,
    );
    assert.equal(waitRateSentence(p), info.sentence);
    assert.ok(!info.sentence.includes("%"), "must not show raw percentage");
    if (p < 0.35) assert.equal(info.sentence.startsWith("Likely to wait."), false);
  }
  assert.equal(waitRateSentence(0.8, true), FAIRNESS_SLOT_SENTENCE);
});

test("30-day care goal and day conversion follow each pet's daily cost", () => {
  assert.equal(DEFAULT_DAILY_COST_CENTS, 50);
  assert.equal(goalCentsForDaily(DEFAULT_DAILY_COST_CENTS), 1500);
  assert.equal(goalCentsForDaily(50), 1500);
  assert.equal(goalCentsForDaily(300), 9000);
  assert.equal(goalCentsForDaily(200), 6000);
  assert.equal(donationPresetLabel(300, 50), "$3 · 6 days");
  assert.equal(donationPresetLabel(500, 50), "$5 · 10 days");
  assert.equal(donationPresetLabel(1500, 50), "$15 · a full month");
  assert.equal(formatDaysForAmount(300, 50), "6 days");
  assert.equal(formatDaysForAmount(500, 50), "10 days");
  assert.equal(formatDaysForAmount(1500, 50), "30 days");
  assert.equal(formatDaysForAmount(300, 300), "1 day");
  assert.equal(formatDaysForAmount(600, 300), "2 days");
  assert.equal(formatDaysForAmount(500, 300), "1.7 days");
  assert.equal(formatDaysForAmount(1000, 200), "5 days");
  for (const spec of DEMO_WAITING_PET_SPECS) {
    assert.equal(spec.dailyCostCents, 50, `${spec.id} daily cost`);
    assert.equal(goalCentsForDaily(spec.dailyCostCents), 1500, `${spec.id} 30-day goal`);
  }
});

test("Why this pet reasons use adopt_train.csv wait rates and omit unsupported claims", () => {
  const adultDog = DEMO_WAITING_PET_SPECS.find((spec) => spec.id === "wait-tessa")!.listing;
  const adultReasons = explainWaitingPet(adultDog, false);
  assert.ok(adultReasons.some((reason) => reason.includes("42%") && reason.includes("2 to 5 years") && reason.includes("28% overall")));
  assert.ok(adultReasons.some((reason) => reason.includes("34%") && reason.includes("mixed-breed dogs") && reason.includes("28% overall")));

  const senior = DEMO_WAITING_PET_SPECS.find((spec) => spec.id === "wait-bobby")!.listing;
  const seniorReasons = explainWaitingPet(senior, false).join(" ");
  assert.equal(/seniors often wait longer/i.test(seniorReasons), false);
  assert.equal(/5\+ years.*often wait longer/i.test(seniorReasons), false);

  for (const spec of DEMO_WAITING_PET_SPECS) {
    for (const reason of explainWaitingPet(spec.listing, false)) {
      assert.equal(/short-hair|short hair|adoption fee|listing text is brief|often wait longer/i.test(reason), false, reason);
    }
  }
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

  // 5 adult pets (not protected) with higher pWait100, plus 1 puppy (age 2) with low pWait100, plus 1 funded pet
  const list = [
    mk("a1", 30, 0.8),
    mk("a2", 36, 0.75),
    mk("a3", 40, 0.7),
    mk("a4", 42, 0.65),
    mk("a5", 45, 0.6),
    mk("puppy", 2, 0.1),
    mk("done", 50, 0.99, 9000),
  ];

  const ordered = selectWaitingOrder(list);
  assert.ok(!ordered.some((p) => p.id === "done"), "funded pet must yield and drop out");
  assert.equal(ordered.length, 6);
  // First 4 are top adults; 5th slot (index 4) MUST be reserved for the protected puppy!
  assert.deepEqual(
    ordered.slice(0, 5).map((p) => p.id),
    ["a1", "a2", "a3", "a4", "puppy"],
  );
  assert.equal(ordered[4]!.fairnessSlot, true);
  assert.equal(isFairnessProtectedAge(2), true);
  assert.equal(isFairnessProtectedAge(60), true);
  assert.equal(isFairnessProtectedAge(36), false);

  // Reasons must disclose the human fairness rule and must never claim photos predict long waits
  const reasons = explainWaitingPet(DEMO_WAITING_PET_SPECS[0]!.listing, true);
  assert.ok(reasons.some((r) => /human fairness rule/i.test(r) && /not learned by the model/i.test(r)));
  for (const spec of DEMO_WAITING_PET_SPECS) {
    for (const r of explainWaitingPet(spec.listing, false)) {
      assert.ok(!/photo predicts|photo helps predict/i.test(r), `reason must not claim photo predicts wait: ${r}`);
    }
  }
});

test("all 8 demo waiting pets have initial funded=0 and pWait100 matching live ONNX model inference", async () => {
  const pets = demoWaitingPets();
  assert.equal(pets.length, 8);
  assert.ok(pets.some((p) => p.species === 1), "must include dogs");
  assert.ok(pets.some((p) => p.species === 2), "must include cats");
  assert.ok(pets.some((p) => p.ageMonths <= 2), "must include very young 0-2 mo pets");
  assert.ok(pets.some((p) => p.ageMonths >= 60), "must include senior 60+ mo pets");
  for (const p of pets) {
    assert.equal(p.fundedCents, 0, `initial funded must be 0 for ${p.id}`);
    assert.equal(p.isDemo, true);
  }

  const prep = JSON.parse(await fs.readFile("public/models/preprocessing.json", "utf8"));
  const textModel = JSON.parse(await fs.readFile("public/models/adoption_text_model.json", "utf8"));
  const [lite, adoption] = await Promise.all([
    ort.InferenceSession.create("public/models/furframe_lite_effb0_int8.onnx", { executionProviders: ["wasm"] }),
    ort.InferenceSession.create("public/models/furframe_adoption_lgbm.onnx", { executionProviders: ["wasm"] }),
  ]);

  for (const spec of DEMO_WAITING_PET_SPECS) {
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
    const probs = Array.from(out.probabilities!.data as Float32Array, Number);
    const computed = probs[4]!;
    assert.ok(
      Math.abs(computed - spec.pWait100) < 1e-4,
      `${spec.id}: expected ${spec.pWait100}, got ${computed}`,
    );
  }
});

test("server API enforces server-side goal/remaining lookup and excludes too-fast & duplicate submits from totals", { timeout: 30000 }, async () => {
  // Use an isolated working directory for .pglite so tests never pollute repo state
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
    // 1. Verify initial /api/waiting-pets has 8 pets all with fundedCents = 0
    const listRes = await handleApi(new Request("http://127.0.0.1:4173/api/waiting-pets"));
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as { pets: { id: string; goalCents: number; fundedCents: number; remainingCents: number }[] };
    assert.equal(listBody.pets.length, 8);
    const clove = listBody.pets.find((p) => p.id === "wait-clove")!;
    assert.equal(clove.goalCents, 1500);
    assert.equal(clove.fundedCents, 0);
    assert.equal(clove.remainingCents, 1500);

    // 2. Too-fast submission (< 2000ms) is held and does NOT add to fundedCents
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
    assert.equal(fastBody.ok, true);
    assert.equal(fastBody.held, true);
    assert.ok(fastBody.reasons.includes("too-fast"));
    assert.equal(fastBody.fundedCents, 0);

    // 3. Valid donation after >= 2100ms counts, and tampering with client remainingCents/goalCents is ignored & capped to server goal
    const tok1 = await getToken("10.0.0.2");
    const tok2 = await getToken("10.0.0.2");
    const tok3 = await getToken("10.0.0.3");
    await new Promise((r) => setTimeout(r, 2100));

    // Normal $5 donation to wait-clove
    const okRes = await handleApi(
      new Request("http://127.0.0.1:4173/api/checkout", {
        method: "POST",
        headers: reqHeaders("10.0.0.2"),
        body: JSON.stringify({
          rescueId: "harbor", // wrong rescueId on purpose — server must override from waiting_pets!
          petName: "Sunny",
          waitingPetId: "wait-clove",
          amountCents: 500,
          remainingCents: 999999, // tampered client field — server must ignore!
          goalCents: 999999, // tampered client field — server must ignore!
          turnstileToken: LOCAL_BOT_TOKEN,
          formToken: tok1.id,
        }),
      }),
    );
    assert.equal(okRes.status, 200);
    const okBody = (await okRes.json()) as { ok: boolean; held: boolean; goalCents: number; fundedCents: number; remainingCents: number; rescueName: string };
    assert.equal(okBody.ok, true);
    assert.equal(okBody.held, false);
    assert.equal(okBody.goalCents, 1500);
    assert.equal(okBody.fundedCents, 500);
    assert.equal(okBody.remainingCents, 1000);
    assert.equal(okBody.rescueName, "East Market Foster Network (demo)");

    // 4. Duplicate submission from same IP with same pet & amount is held and does NOT add to fundedCents
    const dupRes = await handleApi(
      new Request("http://127.0.0.1:4173/api/checkout", {
        method: "POST",
        headers: reqHeaders("10.0.0.2"),
        body: JSON.stringify({
          rescueId: "eastmarket",
          petName: "Sunny",
          waitingPetId: "wait-clove",
          amountCents: 500,
          turnstileToken: LOCAL_BOT_TOKEN,
          formToken: tok2.id,
        }),
      }),
    );
    assert.equal(dupRes.status, 200);
    const dupBody = (await dupRes.json()) as { ok: boolean; held: boolean; reasons: string[]; fundedCents: number };
    assert.equal(dupBody.held, true);
    assert.ok(dupBody.reasons.includes("duplicate"));
    assert.equal(dupBody.fundedCents, 500);

    // 5. Tampered over-funding ($100 when only $10 remains) is capped by server to $10 (goal = $15)
    const capRes = await handleApi(
      new Request("http://127.0.0.1:4173/api/checkout", {
        method: "POST",
        headers: reqHeaders("10.0.0.3"),
        body: JSON.stringify({
          rescueId: "eastmarket",
          petName: "Milo",
          waitingPetId: "wait-clove",
          amountCents: 10000,
          remainingCents: 50000, // tampered!
          turnstileToken: LOCAL_BOT_TOKEN,
          formToken: tok3.id,
        }),
      }),
    );
    assert.equal(capRes.status, 200);
    const capBody = (await capRes.json()) as { amountCents: number; goalCents: number; fundedCents: number; remainingCents: number };
    assert.equal(capBody.amountCents, 1000);
    assert.equal(capBody.goalCents, 1500);
    assert.equal(capBody.fundedCents, 1500);
    assert.equal(capBody.remainingCents, 0);

    // 6. Once fully funded, further donations to wait-clove return HTTP 409
    const tok4 = await getToken("10.0.0.4");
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
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
});
