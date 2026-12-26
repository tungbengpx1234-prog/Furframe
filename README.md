# FurFrame Photo Coach

A free, in-browser listing coach for shelter volunteers, built for the Kaggle hackathon [PetFinder.my AI Fur Good](https://www.kaggle.com/competitions/petfinder-ai-fur-good).

A volunteer adds a pet photo and a few listing fields. The page returns:

- a photo appeal score from 0 to 100, plus a percentile of this model's own training scores
- twelve composition flags, with plain-language retake tips
- a calibrated probability of adoption within 30 days, and a wait band
- what-if edits that rerun the adoption model on one changed field
- a retake comparison that shows the new score next to the previous one
- a shareable adoption card, and a simulated Portrait Pack

Inference stays on the device. onnxruntime-web 1.20.1 (WebAssembly, one thread) loads models from this site. Nothing is uploaded unless the person publishes a share card.

**Payments are simulated.** The banner on every page says so. There is no Stripe charge and no real donation. Rescue names in the form are fictional.

Entrant: Tung Luu (Kaggle `tungluuvn`), solo, Vietnam. The app was built with AI coding agents.

## Try it

**Live app on Cloudflare:** https://furframe.tungbengpx1.workers.dev/ (Worker `furframe`, database D1 `furframe`, Cloudflare Turnstile bot check active on ledger writes). No login is needed; judges can start at https://furframe.tungbengpx1.workers.dev/judges .

To deploy your own copy: `npm run build`, set the public `TURNSTILE_SITE_KEY` in `wrangler.toml`, store the secret with `npx wrangler secret put TURNSTILE_SECRET`, then `npx wrangler deploy`. Never commit the secret.

Choose **Try the Labrador sample** and wait for the first score. The fast model is about 5.6 MB and the adoption model about 5.8 MB, plus about 11 MB of WebAssembly, cached after the first visit. Pro mode is optional and about 22 MB.

Judges can follow `/judges` with no login. Sample photos, the test card number, and the validation page are linked there.

## What is real, and what is simulated

| Real, on device | Simulated, labeled in the UI |
|---|---|
| Appeal, flags, dog/cat check | Monthly sponsorship ($1, $3, $5) |
| Adoption probabilities and wait band | Portrait Pack checkout |
| What-if reruns and retake deltas | Receipts and the impact totals |
| Adoption card PNG download | The three rescue names |

A pledge, checkout, or published card is stored only after a bot check: Cloudflare Turnstile when the server has a widget, otherwise a required person checkbox plus timing, honeypot, and rate limit. Records submitted too fast, with the honeypot filled, or as duplicates are kept and left out of the impact totals. The IP is stored as a hash. Card numbers never leave the browser. The only accepted test number is `4242 4242 4242 4242`.

## Models

Do not retrain these. The files in `public/models/` are the shipped weights.

| File | Role |
|---|---|
| `furframe_lite_effb0_int8.onnx` | Default photo model. Appeal, 12 flags, dog and cat probabilities. |
| `furframe_pro_dino_s_int8.onnx` | Optional photo model. Appeal and flags only. Adoption still uses the fast model. |
| `furframe_adoption_lgbm.onnx` | Five-class adoption speed. Input `features` `[1, 39]`. |
| `adoption_text_model.json` | TF-IDF ridge. Empty text returns the intercept. |
| `preprocessing.json` | Feature order, isotonic table, percentiles, thresholds. |
| `metrics.json` | Cross-validation numbers shown on How it works. |

Image tensor: `[1, 3, 224, 224]`, RGB / 255, EXIF oriented, the whole frame squashed to 224 with no crop. Mean and standard deviation are inside the network.

If `p_dog + p_cat` is under 0.30 the page warns. Under 0.10 it says no dog or cat was found. It never blocks the score. Some real pets scored near 0.02.

Tips do not add points. A flags-only model matched the mean baseline (RMSE 20.59, Spearman 0.02). The coach asks for a retake and shows the new number.

Validation, from `metrics.json`, GroupKFold for photos and StratifiedGroupKFold by RescuerID for adoption:

| Model | Result |
|---|---|
| Appeal, predict the mean | RMSE 20.59 |
| Appeal, 12 flags only | RMSE 20.59, Spearman 0.02 |
| Fast model, EfficientNet-B0 | RMSE 18.58, Spearman 0.38 |
| Precise model, DINOv2-S | RMSE 17.92, Spearman 0.46 |
| Flag mean AUC | 0.864 fast, 0.914 precise |
| Adoption, class prior | AUC 0.50, QWK 0 |
| Adoption, logistic baseline | AUC 0.636, QWK 0.216 |
| Adoption, shipped | AUC 0.704, Brier 0.219, QWK 0.348 (nested thresholds 0.392) |
| Calibration | raw ECE 0.023, isotonic ECE 0.0029 |

Node wasm parity versus fp32, 50 images, one thread: fast model mean absolute appeal difference 0.37 (max 1.27) at about 71 ms; precise model mean 0.20 (max 0.51) at about 509 ms. LightGBM probability max difference about 4e-7. Text score max difference about 1e-6.

The 2019 adoption leaderboard was about 0.45 QWK with rescuer-history and vision-API features this app does not have. The 2021 Pawpularity winners were about 16.8 RMSE with large ensembles. These labels are noisy.

The end-to-end Kaggle notebook (`furframe_training_and_export.ipynb`) reproduces the training, grouped cross-validation and ONNX export. This repository contains no competition images, rows, or scrapes of petfinder.my.

Backbones: timm EfficientNet-B0 and DINOv2-S, both Apache-2.0. onnxruntime-web is MIT. Fonts (Fraunces, Source Sans 3) are OFL and self-hosted.

## Cost per 1,000 active users per month

Assumptions: 3 sessions each, about 25 static requests a session, 4 photos scored on the device, and 2 API calls for 30% of users.

Static assets on Cloudflare Workers are free and unlimited. Worker requests, Turnstile, and D1 stay inside free tiers at this volume. Inference is $0 because it runs on the phone. No paid model API. **About $0.00 per 1,000 users per month.** If the account ever passes the free Worker quota, the paid plan is $5 per month.

Illustrative fundraising, labeled as assumptions, not a forecast: if 3% of 1,000 users gave $3, that is about $90 against about $0 cost. A pessimistic case of 1% giving $2 is about $20.

In a real deployment the shelter or PetFinder.my would be the merchant of record. This demo only records the attribution.

## Run locally

Node 22.

```bash
npm install
npm test
npm run smoke
npm run dev
```

Open http://127.0.0.1:5173 . The dev server answers `/api/*` with a local JSON ledger (`.dev-data/`, not committed) and Cloudflare's always-pass Turnstile test widget. `npm start` after a build uses Postgres when `DATABASE_URL` is set, and a local PGlite database otherwise. The Worker and D1 remain the Cloudflare path.

```bash
npm run build
npm run preview
```

`npm run deploy` builds and runs `wrangler deploy`. It needs `CLOUDFLARE_API_TOKEN` and the Turnstile secret. Do not commit either.

The page sends `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: credentialless` so the wasm runtime can use shared memory. Threads are pinned to 1.

## Demo photos

Public Wikimedia files only. None are from the competition set.

| File | Credit |
|---|---|
| `public/samples/labrador.jpg` | Elf; retouched by Djmirko and FT2. [CC BY-SA 3.0](https://commons.wikimedia.org/wiki/File:YellowLabradorLooking_new.jpg). |
| `public/samples/spaniel.jpg` | Lokal Profil. [CC BY 2.5](https://commons.wikimedia.org/wiki/File:Welsh_Springer_Spaniel.jpg). Resized. |
| `public/samples/cat.jpg` | Alvesgaspar. [CC BY-SA 3.0](https://commons.wikimedia.org/wiki/File:Cat_November_2010-1a.jpg). Resized. |
| `public/samples/eiffel.jpg` | Benh LIEU SONG. [CC BY-SA 3.0](https://commons.wikimedia.org/wiki/File:Tour_Eiffel_Wikimedia_Commons.jpg). Resized. |
| `public/samples/puppy.jpg` | Richard Bartz. [CC BY-SA 2.5](https://commons.wikimedia.org/wiki/File:Keeshond_Siberian_Husky_crossbreed_puppy.jpg). Resized. |
| `public/samples/kitten.jpg` | André Karwath. [CC BY-SA 2.5](https://commons.wikimedia.org/wiki/File:Six_weeks_old_cat_(aka).jpg). Resized. |
| `public/samples/calico.jpg` | Terragio67. [CC BY-SA 4.0](https://commons.wikimedia.org/wiki/File:Calico_cat,_-_Assisi,_Italy.jpg). Resized. |
| `public/samples/tabby-blue.jpg` | AdinaVoicu. [CC0](https://commons.wikimedia.org/wiki/File:Tabby_cat_with_blue_eyes-3336579.jpg). Resized. |
| `public/samples/mixed-dog.jpg` | André Karwath. [CC BY-SA 2.5](https://commons.wikimedia.org/wiki/File:Young_mixed-breed_dog_(aka).jpg). Resized. |

## Submission files

`docs/submission/` holds the judge writeup (`writeup.md`), the end-to-end Kaggle notebook, the cover image, the demo video script, and screenshots of the live app. The notebook metadata is `kernel-metadata.json`.

## License

Code: MIT (`LICENSE`). Documentation, including this file and `WRITEUP.md`: [CC BY 4.0](docs/LICENSE-DOCS).
