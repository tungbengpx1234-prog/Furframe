# FurFrame: Share Your Pet's Photo to Help a Shelter Pet at Risk of a Long Wait

A shared card pairs a pet owner's photo with a shelter pet at high risk of waiting over 100 days, and invites a simulated gift. Built for the Kaggle hackathon [PetFinder.my AI Fur Good](https://www.kaggle.com/competitions/petfinder-ai-fur-good).

The owner adds up to six photos of their own pet, or taps a sample. The photos are scored on the device, and the photo model picks the best one for the card. The adoption model pairs the card with one pet still waiting at a demo rescue. The owner adds a small simulated gift or skips, then shares the card link. The reader sees the waiting pet first, chooses an amount, and presses "Help feed Tessa (demo)". The page shows a simulated receipt, and the progress line updates.

The photo model still scores photos on the device: appeal, composition flags, and a dog/cat check. It does not choose the shelter pet.

Choosing 1 of 5 listings, the model finds a long-waiting pet about 53% of the time (52.8%, 95% CI 49.8–55.9), versus 39% for the age rule (38.8%) and 28% for a random pick (28.2%), about 14 points ahead of the age rule. This comparison measures ranking by score, not the fairness slot or the donation amount. The line "About 7 in 10 similar pets were still waiting after 100 days" uses past listings with similar predicted risk.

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
| Fast model, EfficientNet-B0 | RMSE 18.55, Spearman 0.38 |
| Precise model, DINOv2-S | RMSE 17.94, Spearman 0.46 |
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

These 1,000 users are app users counted for infrastructure cost, not the 1,000 card readers in the funds illustration. 1,000 card readers × 3% × $3 = $90 (illustration only). A pessimistic case of 1% of 1,000 card readers giving $2 is about $20. A shelter trial could compare valid donations per 1,000 card reads with the general donate button.

In a real deployment the shelter or PetFinder.my would be the merchant of record. This demo only records the attribution.

## Run locally

Node 22+ (tested on Node 24). Build before running tests because browser and server tests use `dist/` and `build/server.mjs`.

### Main local run (Node + PostgreSQL / PGlite)

```bash
npm install
npm run build
npm test
npm run smoke
npm start
```

Open http://127.0.0.1:4173 . `npm start` serves both the built frontend and `/api/*`: it uses PostgreSQL when `DATABASE_URL` is set, and a local PGlite database otherwise. The `migrations/` folder is for this Node server (PostgreSQL / PGlite).

### Local Cloudflare Worker + D1 (verified)

```bash
npm run build
npx wrangler dev --local --port 8787 --ip 127.0.0.1 \
  --var TURNSTILE_SITE_KEY:1x00000000000000000000AA \
  --var TURNSTILE_SECRET:1x0000000000000000000000000000000AA
```

Open http://127.0.0.1:8787 . This runs the Cloudflare Worker with a local D1 database and Cloudflare's always-pass Turnstile test keys. The Worker upgrades D1 automatically via `migrate()` (Worker tự nâng cơ sở dữ liệu D1 bằng hàm `migrate()`; thư mục `migrations/` chỉ dành cho bản Node với PostgreSQL / PGlite).

### Vite dev server and static preview

```bash
npm run dev
```

Open http://127.0.0.1:5173 . The dev server answers `/api/*` (including `/api/waiting-pets`) with a local JSON ledger (`.dev-data/`, not committed) and Cloudflare's always-pass Turnstile test widget.

```bash
npm run preview
```

**Note:** `npm run preview` (`vite preview`) serves static files only and has **no `/api/*` backend**; the app falls back to a browser-local ledger. Use `npm start` or `wrangler dev --local` when you need the API.

`npm run deploy` builds and runs `wrangler deploy`. It needs `CLOUDFLARE_API_TOKEN` and the Turnstile secret. Do not commit either.

The page sends `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: credentialless` so the wasm runtime can use shared memory. Threads are pinned to 1.

## Demo photos

Public Wikimedia Commons files only. None are from the competition set. Every user sample and demo waiting pet uses a distinct photo.

| File | Used by | Credit |
|---|---|---|
| `public/samples/labrador.jpg` | Sample (Sunny) | Elf; retouched by Djmirko and FT2. [CC BY-SA 3.0](https://commons.wikimedia.org/wiki/File:YellowLabradorLooking_new.jpg). |
| `public/samples/spaniel.jpg` | Sample (Bryn) | Lokal Profil. [CC BY 2.5](https://commons.wikimedia.org/wiki/File:Welsh_Springer_Spaniel.jpg). Resized. |
| `public/samples/cat.jpg` | Sample (Miso) | Alvesgaspar. [CC BY-SA 3.0](https://commons.wikimedia.org/wiki/File:Cat_November_2010-1a.jpg). Resized. |
| `public/samples/eiffel.jpg` | Sample (Not a pet) | Benh LIEU SONG. [CC BY-SA 3.0](https://commons.wikimedia.org/wiki/File:Tour_Eiffel_Wikimedia_Commons.jpg). Resized. |
| `public/samples/bruno-retriever.jpg` | Waiting pet (Bruno) | Morphdog. [CC BY-SA 4.0](https://commons.wikimedia.org/wiki/File:Golden_Retriever_medium-to-light-coat.jpg). Resized. |
| `public/samples/tessa-mixed.jpg` | Waiting pet (Tessa) | Olga Ernst. [CC BY-SA 4.0](https://commons.wikimedia.org/wiki/File:Mixed_breed_dog.jpg). Resized. |
| `public/samples/mixed-dog.jpg` | Waiting pet (Bobby) | André Karwath aka Aka. [CC BY-SA 2.5](https://commons.wikimedia.org/wiki/File:Young_mixed-breed_dog_(aka).jpg). Resized. |
| `public/samples/nori-tabby.jpg` | Waiting pet (Nori) | Hisashi from Japan; derivative work by Caspian blue. [CC BY-SA 2.0](https://commons.wikimedia.org/wiki/File:Orange_tabby_cat_sitting_on_fallen_leaves-Hisashi-01A.jpg). Resized. |
| `public/samples/calico.jpg` | Waiting pet (Marigold) | Terragio67. [CC BY-SA 4.0](https://commons.wikimedia.org/wiki/File:Calico_cat,_-_Assisi,_Italy.jpg). Resized. |
| `public/samples/tabby-blue.jpg` | Waiting pet (Iris) | AdinaVoicu. [CC0](https://commons.wikimedia.org/wiki/File:Tabby_cat_with_blue_eyes-3336579.jpg). Resized. |
| `public/samples/puppy.jpg` | Waiting pet (Pip) | Richard Bartz, Munich aka Makro Freak. [CC BY-SA 2.5](https://commons.wikimedia.org/wiki/File:Keeshond_Siberian_Husky_crossbreed_puppy.jpg). Resized. |
| `public/samples/kitten.jpg` | Waiting pet (Clove) | André Karwath aka Aka. [CC BY-SA 2.5](https://commons.wikimedia.org/wiki/File:Six_weeks_old_cat_(aka).jpg). Resized. |

## Submission files

`docs/submission/` holds the judge writeup (`writeup.md`), the end-to-end Kaggle notebook, the cover image, the demo video script, and screenshots of the live app. The notebook metadata is `kernel-metadata.json`.

## License

Code: MIT (`LICENSE`). Documentation, including this file and `WRITEUP.md`: [CC BY 4.0](docs/LICENSE-DOCS).
