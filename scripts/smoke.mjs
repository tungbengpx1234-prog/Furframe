import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import * as ort from "onnxruntime-web";

ort.env.wasm.numThreads = 1;
ort.env.wasm.wasmPaths = new URL("../node_modules/onnxruntime-web/dist/", import.meta.url).href;

const prep = JSON.parse(readFileSync(new URL("../public/models/preprocessing.json", import.meta.url), "utf8"));

async function tensorFromFile(path) {
  const { data, info } = await sharp(path)
    .rotate()
    .resize(224, 224, { fit: "fill" })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (info.channels !== 3) throw new Error(`expected 3 channels, got ${info.channels}`);
  const plane = 224 * 224;
  const out = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) {
    out[i] = data[i * 3] / 255;
    out[plane + i] = data[i * 3 + 1] / 255;
    out[2 * plane + i] = data[i * 3 + 2] / 255;
  }
  return out;
}

async function score(session, file) {
  const tensor = await tensorFromFile(file);
  const started = performance.now();
  const output = await session.run({ image: new ort.Tensor("float32", tensor, [1, 3, 224, 224]) });
  const ms = performance.now() - started;
  return {
    appeal: Number(output.appeal.data[0]),
    pDog: output.p_dog ? Number(output.p_dog.data[0]) : null,
    pCat: output.p_cat ? Number(output.p_cat.data[0]) : null,
    flags: output.flags.data.length,
    ms,
  };
}

const lite = await ort.InferenceSession.create(fileURLToPath(new URL("../public/models/furframe_lite_effb0_int8.onnx", import.meta.url)), {
  executionProviders: ["wasm"],
  graphOptimizationLevel: "all",
});
const adopt = await ort.InferenceSession.create(fileURLToPath(new URL("../public/models/furframe_adoption_lgbm.onnx", import.meta.url)), {
  executionProviders: ["wasm"],
  graphOptimizationLevel: "all",
});

const lab = await score(lite, fileURLToPath(new URL("../public/samples/labrador.jpg", import.meta.url)));
const tower = await score(lite, fileURLToPath(new URL("../public/samples/eiffel.jpg", import.meta.url)));
const features = new Float32Array(prep.adoption_model.feature_order.length);
features.fill(Number.NaN);
features[0] = 1;
features[1] = 24;
const adoptOut = await adopt.run({ features: new ort.Tensor("float32", features, [1, 39]) });
const probs = Array.from(adoptOut.probabilities.data);

console.log(JSON.stringify({ lab, tower, adoptProbs: probs, adoptSum: probs.reduce((s, v) => s + v, 0) }, null, 2));

if (!(lab.pDog > 0.4)) throw new Error(`Labrador dog probability too low: ${lab.pDog}`);
if (!(lab.appeal > 25 && lab.appeal < 70)) throw new Error(`Labrador appeal out of range: ${lab.appeal}`);
if (!((tower.pDog ?? 0) + (tower.pCat ?? 0) < 0.15)) throw new Error("Eiffel Tower was not gated as a non-pet");
if (Math.abs(probs.reduce((s, v) => s + v, 0) - 1) > 0.02) throw new Error("Adoption probabilities do not sum to 1");
console.log("smoke ok");
