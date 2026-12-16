<!-- Documentation license: CC BY 4.0. See docs/LICENSE-DOCS. -->

# FurFrame Photo Coach: ML models (built 17 Dec 2026, ICT)

All numbers come from cross-validation on the competition starter data. No dataset images or rows are in this folder. It holds only trained weights, aggregate stats (percentiles, breed frequencies, isotonic table) and metrics.

## Where the training ran (read first)
Kaggle refused every kernel push from `tungluuvn` with **"Your account is too new to run notebooks. Please try again later."** This happened even with internet off and CPU only. So the whole pipeline ran on the box's CPU. The official competition zip was read by HTTP range requests (remotezip on the Kaggle API's signed download URL), one image at a time in memory. Nothing from the dataset was written to disk except two private CSVs (`work/pawp_train.csv`, `work/adopt_train.csv`) and the embedding arrays, all in `/workspace/petfinder/work` (not public). The scripts are in `/workspace/petfinder/kernels/local_pipeline/`. The public end-to-end notebook still needs to be ported to `/kaggle/input` paths once Kaggle lets the account run notebooks. This may need the account to age or be phone-verified.

## Files
| File | Size | What it does |
|---|---|---|
| furframe_lite_effb0_int8.onnx | 5.6 MB | EfficientNet-B0 (timm, Apache-2.0) + ridge appeal head + 12 flag heads + ImageNet dog/cat mass (pet gate). Default model. |
| furframe_pro_dino_s_int8.onnx | 22.5 MB | DINOv2-S/14 at 224 (Apache-2.0) + ridge appeal head + 12 flag heads. More accurate. Optional "precise mode". It is over the 10 MB target but under Cloudflare's 25 MiB per-file limit. |
| furframe_adoption_lgbm.onnx | 5.8 MB | LightGBM, 5-class AdoptionSpeed, 39 float features |
| adoption_text_model.json | 0.1 MB | TF-IDF (1-2 grams, 3,000 terms) + ridge, which gives the `text_score` feature |
| preprocessing.json | | Input specs, feature order and codes, percentiles, isotonic calibration, thresholds |
| metrics.json | | Every CV metric, baseline, parity result and size |

## Results (honest)
**Photo appeal (Pawpularity, n=9,912).** 5-fold GroupKFold. Near-duplicate photos (34 pairs) are kept in the same fold.
| Model | CV RMSE | Spearman |
|---|---|---|
| Predict the mean (baseline) | 20.59 | n/a |
| 12 human flags only (ridge) | 20.59 | 0.02 |
| Image stats (brightness, contrast, sharpness) | 20.57 | 0.04 |
| MobileNetV4-S frozen + ridge | 18.84 | 0.35 |
| MobileNetV4-M frozen + ridge | 18.48 | 0.38 |
| **EfficientNet-B0 frozen + ridge (lite)** | **18.58** | **0.37** |
| **DINOv2-S frozen + ridge (pro)** | **17.92** | **0.46** |

For reference, the 2021 winners reached about 16.8 with big ensembles. The labels are noisy, so treat the score as a rough "attention" signal, not a verdict.

**Composition flags.** Mean OOF ROC-AUC is 0.864 (lite) and 0.914 (pro); the baseline is 0.5. The weakest flags are Action (0.64 lite) and Blur (0.77 lite). Collage, Human, Info, Near and Occlusion are all above 0.9.
**Warning for the tip engine:** the flags themselves barely predict Pawpularity (the flags-only model equals the mean baseline). The OLS associations, in points with 95% CI, are: Blur -3.8 [-5.7,-1.8], Face +2.5 [0.7,4.3], Eyes -2.5 [-4.0,-1.0]. All other flags are not significant. Tips should therefore lean on re-scoring with the appeal model (retake, then show the delta) and on clear photo-quality advice (sharp, face visible). Do not claim "+X points if eyes visible".

**Adoption speed (n=14,993, 5,595 rescuers).** StratifiedGroupKFold by RescuerID. The text model is nested inside the folds.
| Model | QWK (argmax) | QWK (nested thresholds) | AUC adopted ≤30d | Brier ≤30d | Log loss |
|---|---|---|---|---|---|
| Class prior / majority (baseline) | 0.000 | 0.000 | 0.50 | 0.250 | 1.465 |
| Logistic, basic tabular (baseline) | 0.216 | 0.259 | 0.636 | 0.236 | 1.416 |
| LightGBM, tabular only | 0.315 | 0.362 | 0.685 | 0.225 | 1.405 |
| **LightGBM + text_score + lite photo features (shipped)** | **0.348** | **0.392** | **0.704** | **0.219** | **1.389** |

- Fold QWK ranges from 0.32 to 0.37. Dogs score 0.378 and cats 0.304.
- Calibration of P(≤30d): raw ECE is 0.023. Nested isotonic calibration brings it to 0.003 (Brier 0.2187). The isotonic table is in preprocessing.json.
- Features are limited to what a rescuer types in the app, plus the lite photo model on photo 1. That is why the scores sit below the 2019 leaderboard, which reached about 0.45 using rescuer counts and Google Vision/NLP JSON.
- The strongest features by gain are img_appeal, Age, text_score and the img flags. So the photo model actually feeds the outlook.

## Parity (50 samples)
- Torch fp32 vs fp32 ONNX: max diff 5e-5.
- int8 vs fp32 reference, in onnxruntime-web 1.20.1 (wasm, Node):
  - Lite: appeal mean |diff| 0.37, max 1.27 (points on 1-100); flags max 0.094; pet prob max 0.047.
  - Pro: appeal mean 0.20, max 0.51; flags max 0.055.
- LightGBM ONNX vs Python LightGBM, including 5 rows with no photo (NaN): max prob diff 4e-7.
- JS TF-IDF re-implementation vs sklearn: max diff 1e-6.
- Speed (Node wasm, 1 thread): lite about 71 ms per image, pro about 510 ms per image. Browsers with SIMD and threads are similar or faster.

## Fresh inputs (Wikimedia photos, not training data)
| Photo | p_dog | p_cat | Appeal (lite / pro) |
|---|---|---|---|
| Labrador | 0.83 | | 45 / 45 |
| Cat | | 0.93 | 34 / 39 |
| Eiffel Tower | 0.03 | 0.00 | 49 / 53 |

The appeal score means nothing on non-pet images, so **always gate on p_dog+p_cat**. Use a soft warning below 0.3 and "no dog or cat found" below 0.1. Some real PetFinder pets scored as low as 0.02, so do not hard-block.

## How the app loads the models (browser)
1. Use `onnxruntime-web` (tested on 1.20.1) with `executionProviders: ['wasm']`. WebGPU is optional. DequantizeLinear, Conv and MatMul are standard ops. Self-host the .wasm files. Cache the models in Cache Storage. Load the 22.5 MB pro model only on demand.
2. Image prep: apply EXIF orientation, then draw the **whole image squashed to 224x224** (no crop) on a canvas. Take RGB, divide by 255 and convert to a Float32Array in NCHW order [1,3,224,224]. Feed it as `image`. Do NOT apply mean/std; that is inside the model. Canvas resampling differs slightly from PIL bilinear (small drift, about the size of the int8 drift). Set `imageSmoothingQuality='high'`.
3. Outputs: `appeal` (1-100), `flags` [12] in the order of `preprocessing.json.image_models.flag_order`, and for lite also `p_dog` and `p_cat`. To show a percentile, interpolate in `appeal_percentiles` (101 values, 0th to 100th percentile of the model's own predictions on the training set). This is better than showing the raw score, which clusters around 30-45.
4. Adoption outlook: build a Float32Array of 39 features in `adoption_model.feature_order`. The codes are in `feature_notes`, plus the `breed1_freq` lookup. The img_* features come from the **lite** model on photo 1; use NaN if there is no photo. `text_score` comes from adoption_text_model.json. Tokenize like this: lowercase, then `s.match(/\b\w\w+\b/g)`, plus bigrams joined by a space. Use tf=1+ln(count) times idf, L2-normalize over present terms, then intercept + dot(coef). Run the ONNX model and read `probabilities` [5].
   - P(adopted ≤30 days) = P0+P1+P2, then isotonic interpolation (iso_x to iso_y).
   - Wait band: E = sum k·Pk, then count the thresholds below E.
5. "What holds it back": rerun the same ONNX model with single edits (sterilized = yes, vaccinated = yes, more photos, longer description, a better photo's img_* values) and show the change in P(≤30d). This is faithful to the model, needs no SHAP export, and is cheap (under 1 ms per run).

## Known limits
- Photo appeal is trained on Malaysian PetFinder photos with noisy view-based labels. Expect RMSE of about 18. It is a relative ranking aid, not ground truth.
- The adoption model reflects 2019 Malaysian listings: fee in MYR, Malaysian state ids. For non-Malaysian users, set State to the most common value (Selangor 41326) and say so.
- Images are squashed, not cropped. Very wide panoramas get distorted, so suggest cropping in the UI.
- Not done yet: fine-tuning (CPU only), the M3 pet detector beyond the ImageNet classes, and a public Kaggle notebook (blocked).
