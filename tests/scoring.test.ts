import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseWrite, heuristicFlags } from "../shared/ledger.ts";
import {
  appealPercentile,
  buildFeatureMap,
  flagTips,
  isMixedBreed,
  p30FromProbs,
  packFeatures,
  petGate,
  piecewiseLinear,
  waitFromProbs,
  type ListingInput,
  type Prep,
} from "../shared/scoring.ts";
import { textScore, type TextModel } from "../shared/text.ts";

const prep = JSON.parse(readFileSync(new URL("../public/models/preprocessing.json", import.meta.url), "utf8")) as Prep;
const textModel = JSON.parse(readFileSync(new URL("../public/models/adoption_text_model.json", import.meta.url), "utf8")) as TextModel;

const listing: ListingInput = {
  name: "Sunny",
  species: 1,
  ageMonths: 24,
  breed1: 141,
  breed2: 0,
  gender: 1,
  color1: 4,
  color2: 0,
  color3: 0,
  size: 3,
  fur: 1,
  vaccinated: 1,
  dewormed: 1,
  sterilized: 2,
  health: 1,
  quantity: 1,
  fee: 0,
  state: 41326,
  videoAmt: 0,
  photoAmt: 1,
  description: "Friendly dog who likes walks.",
};

test("feature order is 39 names and packs in that order", () => {
  assert.equal(prep.adoption_model.feature_order.length, 39);
  assert.equal(prep.adoption_model.feature_order[0], "Type");
  assert.equal(prep.adoption_model.feature_order.at(-1), "text_score");
  const map = buildFeatureMap(listing, null, 1.25, prep);
  const packed = packFeatures(map, prep.adoption_model.feature_order);
  assert.equal(packed.length, 39);
  assert.equal(packed[0], 1);
  assert.equal(packed[1], 24);
  assert.ok(Number.isNaN(packed[prep.adoption_model.feature_order.indexOf("img_appeal")]));
  assert.equal(packed.at(-1), 1.25);
  assert.equal(isMixedBreed(307, 0), 1);
  assert.equal(isMixedBreed(141, 0), 0);
  assert.equal(isMixedBreed(141, 109), 1);
});

test("text score of an empty description is the intercept", () => {
  assert.ok(Math.abs(textScore("", textModel) - textModel.intercept) < 1e-9);
  const scored = textScore("Friendly dog who likes walks and a calm home.", textModel);
  assert.ok(Number.isFinite(scored));
  assert.notEqual(scored, textModel.intercept);
});

test("isotonic calibration clips and the wait band counts thresholds", () => {
  const { iso_x, iso_y } = prep.adoption_model.isotonic;
  assert.equal(piecewiseLinear(-1, iso_x, iso_y), iso_y[0]);
  assert.equal(piecewiseLinear(2, iso_x, iso_y), iso_y.at(-1));
  const mid = piecewiseLinear((iso_x[2]! + iso_x[3]!) / 2, iso_x, iso_y);
  assert.ok(mid >= Math.min(iso_y[2]!, iso_y[3]!) - 1e-9);
  const probs = [0.1, 0.2, 0.3, 0.25, 0.15];
  const p30 = p30FromProbs(probs, prep);
  assert.ok(p30.raw > 0.59 && p30.raw < 0.61);
  assert.ok(p30.calibrated >= 0 && p30.calibrated <= 1);
  const wait = waitFromProbs(probs, prep);
  assert.ok(wait.index >= 0 && wait.index <= 4);
});

test("appeal percentile uses the 0th to 100th table", () => {
  const table = prep.image_models.lite.appeal_percentiles;
  assert.equal(table.length, 101);
  assert.equal(appealPercentile(table[0]! - 1, table), 0);
  assert.equal(appealPercentile(table[100]!, table), 100);
  const at40 = appealPercentile(table[40]!, table);
  assert.ok(Math.abs(at40 - 40) < 1e-6);
});

test("tips do not promise added points", () => {
  const flags = prep.image_models.flag_order.map(() => 0.1);
  flags[prep.image_models.flag_order.indexOf("Blur")] = 0.9;
  flags[prep.image_models.flag_order.indexOf("Face")] = 0.1;
  const tips = flagTips(prep.image_models.flag_order, flags);
  assert.ok(tips.length > 0);
  const blob = tips.map((tip) => `${tip.title} ${tip.body}`).join(" ");
  assert.equal(/\+\s*\d+(\.\d+)?\s*points/i.test(blob), false);
});

test("pet gate never implies a hard block", () => {
  assert.equal(petGate(0.05).level, "none");
  assert.match(petGate(0.05).message, /not meaningful|not a block|not blocked|not a block|You can still/i);
  assert.equal(petGate(0.2).level, "soft");
  assert.equal(petGate(0.8).level, "ok");
});

test("pledge parsing accepts only the three amounts", () => {
  const ok = parseWrite({
    kind: "pledge",
    amountCents: 300,
    rescueId: "harbor",
    petName: "Sunny",
    turnstileToken: "token",
    formToken: "form",
    honeypot: "",
  });
  assert.equal(ok.ok, true);
  const bad = parseWrite({
    kind: "pledge",
    amountCents: 250,
    rescueId: "harbor",
    petName: "Sunny",
    turnstileToken: "token",
    formToken: "form",
  });
  assert.equal(bad.ok, false);
  const fast = heuristicFlags({ honeypot: "", issuedAt: 1_000, now: 1_500, duplicate: false });
  assert.equal(fast.flagged, true);
  assert.ok(fast.reasons.includes("too-fast"));
});
