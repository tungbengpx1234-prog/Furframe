import * as ort from "onnxruntime-web";
import { cachedRetryable } from "./cached";
import { textScore, type TextModel } from "../../shared/text";
import {
  appealPercentile,
  buildFeatureMap,
  p30FromProbs,
  packFeatures,
  petGate,
  waitFromProbs,
  whatIfCandidates,
  type ListingInput,
  type LitePhoto,
  type Prep,
  type WhatIf,
} from "../../shared/scoring";

ort.env.wasm.numThreads = 1;
ort.env.wasm.wasmPaths = `${import.meta.env.BASE_URL}ort/`;

export type Timed<T> = T & { ms: number };

export type PhotoRead = {
  appeal: number;
  percentile: number;
  flags: number[];
  pDog: number;
  pCat: number;
  petProb: number;
  ms: number;
  mode: "lite" | "pro";
};

export type Outlook = {
  probs: number[];
  p30raw: number;
  p30: number;
  bandIndex: number;
  bandLabel: string;
  expected: number;
  textScore: number;
  ms: number;
};

let prepPromise: Promise<Prep> | null = null;
let textPromise: Promise<TextModel> | null = null;
let liteSession: Promise<ort.InferenceSession> | null = null;
let proSession: Promise<ort.InferenceSession> | null = null;
let adoptSession: Promise<ort.InferenceSession> | null = null;

function loadJson<T>(url: string): Promise<T> {
  return fetch(url).then((res) => {
    if (!res.ok) throw new Error(`Could not load ${url}`);
    return res.json() as Promise<T>;
  });
}

export function loadPrep(): Promise<Prep> {
  return cachedRetryable(
    () => prepPromise,
    (value) => (prepPromise = value),
    () => loadJson<Prep>(`${import.meta.env.BASE_URL}models/preprocessing.json`),
  );
}

export function loadTextModel(): Promise<TextModel> {
  return cachedRetryable(
    () => textPromise,
    (value) => (textPromise = value),
    () => loadJson<TextModel>(`${import.meta.env.BASE_URL}models/adoption_text_model.json`),
  );
}

function session(file: string): Promise<ort.InferenceSession> {
  return ort.InferenceSession.create(`${import.meta.env.BASE_URL}models/${file}`, {
    executionProviders: ["wasm"],
    graphOptimizationLevel: "all",
  });
}

export function loadLite(): Promise<ort.InferenceSession> {
  return cachedRetryable(
    () => liteSession,
    (value) => (liteSession = value),
    () => session("furframe_lite_effb0_int8.onnx"),
  );
}

export function loadPro(): Promise<ort.InferenceSession> {
  return cachedRetryable(
    () => proSession,
    (value) => (proSession = value),
    () => session("furframe_pro_dino_s_int8.onnx"),
  );
}

export function loadAdoption(): Promise<ort.InferenceSession> {
  return cachedRetryable(
    () => adoptSession,
    (value) => (adoptSession = value),
    () => session("furframe_adoption_lgbm.onnx"),
  );
}

async function runImage(which: "lite" | "pro", tensor: Float32Array): Promise<PhotoRead> {
  const prep = await loadPrep();
  const model = which === "lite" ? await loadLite() : await loadPro();
  const started = performance.now();
  const output = await model.run({
    image: new ort.Tensor("float32", tensor, [1, 3, 224, 224]),
  });
  const ms = performance.now() - started;
  const appeal = Number(output.appeal?.data?.[0] ?? Number.NaN);
  const flags = output.flags?.data ? Array.from(output.flags.data as ArrayLike<number>, Number) : [];
  const table = which === "lite" ? prep.image_models.lite.appeal_percentiles : prep.image_models.pro.appeal_percentiles;
  let pDog = 0;
  let pCat = 0;
  if (which === "lite") {
    pDog = Number(output.p_dog?.data?.[0] ?? 0);
    pCat = Number(output.p_cat?.data?.[0] ?? 0);
  }
  return {
    appeal,
    percentile: appealPercentile(appeal, table),
    flags,
    pDog,
    pCat,
    petProb: pDog + pCat,
    ms,
    mode: which,
  };
}

export function scoreLite(tensor: Float32Array): Promise<PhotoRead> {
  return runImage("lite", tensor);
}

export function scorePro(tensor: Float32Array): Promise<PhotoRead> {
  return runImage("pro", tensor);
}

export async function scoreAdoption(listing: ListingInput, photo: LitePhoto | null): Promise<Outlook> {
  const [prep, textModel, model] = await Promise.all([loadPrep(), loadTextModel(), loadAdoption()]);
  const text = textScore(listing.description, textModel);
  const map = buildFeatureMap(listing, photo, text, prep);
  const features = packFeatures(map, prep.adoption_model.feature_order);
  const started = performance.now();
  const output = await model.run({
    features: new ort.Tensor("float32", features, [1, 39]),
  });
  const ms = performance.now() - started;
  const probs = output.probabilities?.data
    ? Array.from(output.probabilities.data as ArrayLike<number>, Number)
    : [];
  const p30 = p30FromProbs(probs, prep);
  const wait = waitFromProbs(probs, prep);
  return {
    probs,
    p30raw: p30.raw,
    p30: p30.calibrated,
    bandIndex: wait.index,
    bandLabel: wait.label,
    expected: wait.expected,
    textScore: text,
    ms,
  };
}

export async function runWhatIfs(
  listing: ListingInput,
  photo: LitePhoto | null,
  photos: LitePhoto[],
  coverIndex: number,
  baseP30: number,
): Promise<{ title: string; detail: string; p30: number; delta: number }[]> {
  const [prep, textModel, model] = await Promise.all([loadPrep(), loadTextModel(), loadAdoption()]);
  const text = textScore(listing.description, textModel);
  const base = buildFeatureMap(listing, photo, text, prep);
  const candidates: WhatIf[] = whatIfCandidates(listing, base, photos, coverIndex, (description) =>
    textScore(description, textModel),
  );
  const scored = [];
  for (const candidate of candidates) {
    const features = packFeatures(candidate.map, prep.adoption_model.feature_order);
    const output = await model.run({
      features: new ort.Tensor("float32", features, [1, 39]),
    });
    const probs = output.probabilities?.data
      ? Array.from(output.probabilities.data as ArrayLike<number>, Number)
      : [];
    const p30 = p30FromProbs(probs, prep).calibrated;
    const delta = p30 - baseP30;
    if (delta >= 0.005) {
      scored.push({ title: candidate.title, detail: candidate.detail, p30, delta });
    }
  }
  scored.sort((a, b) => b.delta - a.delta);
  return scored.slice(0, 5);
}

export function gateMessage(petProb: number): ReturnType<typeof petGate> {
  return petGate(petProb);
}

export async function warmDefaults(onStatus: (message: string) => void): Promise<void> {
  onStatus("Loading the photo model, about 5.6 MB. The first visit is the slow one.");
  await Promise.all([loadPrep(), loadTextModel(), loadLite()]);
  onStatus("Loading the adoption model, about 5.8 MB.");
  await loadAdoption();
  onStatus("Models are ready on this device.");
}
