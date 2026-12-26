import fs from "node:fs/promises";
import sharp from "sharp";
import ort from "onnxruntime-web";
import { buildFeatureMap, packFeatures } from "../shared/scoring.ts";
import { textScore } from "../shared/text.ts";
import { DEMO_WAITING_PET_SPECS, waitRateInTen } from "../shared/fundraising.ts";

const prep = JSON.parse(await fs.readFile("public/models/preprocessing.json", "utf8"));
const textModel = JSON.parse(await fs.readFile("public/models/adoption_text_model.json", "utf8"));
const [lite, adoption] = await Promise.all([
  ort.InferenceSession.create("public/models/furframe_lite_effb0_int8.onnx", { executionProviders: ["wasm"] }),
  ort.InferenceSession.create("public/models/furframe_adoption_lgbm.onnx", { executionProviders: ["wasm"] }),
]);

async function tensorFromFile(filePath) {
  const { data } = await sharp(filePath)
    .rotate()
    .resize(224, 224, { fit: "fill" })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const plane = 224 * 224;
  const out = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) {
    const p = i * 3;
    out[i] = data[p] / 255;
    out[plane + i] = data[p + 1] / 255;
    out[2 * plane + i] = data[p + 2] / 255;
  }
  return out;
}

for (const spec of DEMO_WAITING_PET_SPECS) {
  const imgTensor = await tensorFromFile("public" + spec.photoUrl);
  const liteOut = await lite.run({ image: new ort.Tensor("float32", imgTensor, [1, 3, 224, 224]) });
  const appeal = Number(liteOut.appeal.data[0]);
  const flags = Array.from(liteOut.flags.data, Number);
  const petProb = Number(liteOut.p_dog.data[0]) + Number(liteOut.p_cat.data[0]);

  const ts = textScore(spec.listing.description, textModel);
  const map = buildFeatureMap(spec.listing, { appeal, flags, petProb }, ts, prep);
  const features = packFeatures(map, prep.adoption_model.feature_order);
  const out = await adoption.run({ features: new ort.Tensor("float32", features, [1, 39]) });
  const probs = Array.from(out.probabilities.data, Number);
  const pWait100 = Number(probs[4].toFixed(6));
  const band = waitRateInTen(pWait100);
  console.log(JSON.stringify({ id: spec.id, name: spec.name, age: spec.listing.ageMonths, appeal: Number(appeal.toFixed(1)), petProb: Number(petProb.toFixed(3)), pWait100, phrase: band.phrase }));
}
