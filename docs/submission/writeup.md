# FurFrame Photo Coach

Docs: CC BY 4.0. Code: MIT. Entrant: Tung Luu (Kaggle tungluuvn), solo, Vietnam.

**Live demo:** https://furframe.tungbengpx1.workers.dev/ (no login; judge guide at /judges)
**Code:** https://github.com/tungbengpx1234-prog/Furframe

## 1. Problem

Shelter volunteers write listings between other jobs, often on a phone. A dull photo or thin description gets less attention, and attention is how a pet gets a visit. A lone donate button does not tell the volunteer what to change. Volunteers need feedback they can act on in minutes, on their own device.

## 2. Solution and journeys

FurFrame is a free listing coach. The volunteer uploads up to five photos and fills in species, age, breed, health, fee and description. It returns:

- a photo appeal score (0 to 100) with a percentile against the model's training scores;
- twelve composition flags (face, eyes, blur, collage, human...) with retake tips;
- a calibrated chance of adoption within 30 days, a wait band, and "what-if" edits that rerun the adoption model with one field changed;
- a retake comparison showing new numbers beside the previous ones;
- a shareable adoption card (PNG or share link with sponsor button).

Journeys:

1. **Rescuer (free):** score, read tips, retake, rescore, share.
2. **Pet owner (Premium Feature):** runs the same coach on their own pet and unlocks a Portrait Pack: a center-focus photo plus "Adopt me" and birthday posters, drawn on the device, behind a pay-what-you-want form suggested at $2 to $3.
3. **Supporter (Community Engagement):** opens a shared card and pledges $1, $3 or $5 a month toward that pet's care. Each card is tied to one pet.

A pet check (dog + cat probability) warns below 0.30 and says "no dog or cat found" below 0.10. It never blocks, because some real pets scored near 0.02.

## 3. Who pays and how money reaches rescues

Two payers, both routed to rescues: **pet owners** pay what they want for the Portrait Pack, framed as a donation with a perk; **supporters** pledge a small monthly amount tied to one listed pet.

In production, the shelter or PetFinder.my is merchant of record. Gifts go through its existing payment provider into its own account, or through a platform that pays out to verified rescues. FurFrame only creates the donation intent and records which pet or card drove the gift. Collecting donations for third parties can carry legal duties the operator would handle.

**Simulated versus live.** Live: inference, scoring, tips, retake comparison, card and Portrait Pack rendering, Turnstile, and the D1 ledger. Simulated and labeled on every page: checkout, pledges, receipts and impact totals. There is no Stripe integration and no real payment processing. The test card 4242 4242 4242 4242 is checked in the browser and never sent. Rescue names are fictional.

## 4. Data science in the product

Both starter datasets drive product steps.

| Model | Role in the app | Size |
|---|---|---|
| Lite: EfficientNet-B0 (Apache-2.0), frozen + linear heads, int8 | Default appeal, 12 flags, pet check | 5.63 MB |
| Pro: DINOv2-S/14 (Apache-2.0), frozen + heads, int8 | Optional precise mode | 22.5 MB |
| LightGBM, 5-class AdoptionSpeed, 39 features | 30-day chance, wait band, what-ifs | 5.79 MB |
| TF-IDF (1-2 grams) + ridge | Description score, one LightGBM feature | 0.1 MB |

Adoption features are only what a rescuer can type, plus the Lite model's outputs on the cover photo. There is no paid LLM or vision API. Flags alone barely predict appeal, so the app never claims "+X points"; it asks for a retake and shows the measured change.

## 5. Validation

**Photo appeal** (Pawpularity, n = 9,912): 5-fold GroupKFold; near-duplicate photos (34 pairs, DINOv2 cosine > 0.95) stay in the same fold.

| Model | CV RMSE | Spearman |
|---|---|---|
| Predict the mean (baseline) | 20.59 | n/a |
| 12 human flags only (ridge) | 20.59 | 0.02 |
| Image stats (baseline) | 20.57 | 0.04 |
| **Lite: EfficientNet-B0 int8** | **18.58** | **0.375** |
| **Pro: DINOv2-S int8** | **17.92** | **0.457** |

Flag detection mean ROC-AUC is 0.864 (Lite) and 0.914 (Pro), versus 0.5 for chance. In a joint OLS of Pawpularity on the flags, only blur (-3.8 points, 95% CI -5.7 to -1.8), face (+2.5, 0.7 to 4.3) and eyes (-2.5, -4.0 to -1.0) cleared the interval; these are associations. The 2021 winners reached about 16.8 RMSE with large ensembles; labels are noisy.

**Adoption speed** (n = 14,993 listings, 5,595 rescuers): 5-fold StratifiedGroupKFold by RescuerID; the text model is nested inside folds.

| Model | QWK (argmax) | QWK (nested thresholds) | AUC within 30 days | Brier | ECE |
|---|---|---|---|---|---|
| Class prior (baseline) | 0.000 | 0.000 | 0.501 | 0.250 | 0.000 |
| Logistic, basic tabular (baseline) | 0.216 | 0.259 | 0.636 | 0.236 | 0.014 |
| LightGBM, tabular only | 0.315 | 0.362 | 0.685 | 0.225 | 0.037 |
| **LightGBM + text + Lite photo features (shipped)** | **0.348** | **0.392** | **0.704** | **0.219** | **0.023** |

Nested isotonic calibration lowers the 30-day ECE from 0.023 to 0.0029 (Brier 0.2187). QWK is 0.378 for dogs and 0.304 for cats. The 2019 leaderboard (about 0.45 QWK) used rescuer-history and vision-API features this app lacks.

**Browser parity.** On 50 images, onnxruntime-web 1.20.1 (WebAssembly, one thread, Node) versus fp32 PyTorch: Lite mean absolute appeal drift 0.37 (max 1.27) at about 71 ms per image; Pro mean 0.20 (max 0.51) at about 509 ms. LightGBM probabilities match Python within 4.3e-7; the JavaScript text score matches scikit-learn within 9.9e-7.

**Fresh inputs.** Demo photos are CC-licensed Wikimedia files, never used in training. The Labrador scores 45.4 (Lite), dog probability 0.83. The Eiffel Tower scores about 50 but has pet probability 0.03, triggering the warning.

## 6. Bot and abuse filtering

Every D1 write (pledge, Portrait Pack checkout, published card) requires a token from a Cloudflare Turnstile Managed widget. The Worker verifies it server-side with siteverify before inserting a row and rejects requests without a valid token. Also: same-origin checks, 10 writes per 10 minutes, a honeypot and a form token. Submits under two seconds, duplicates and honeypot hits are stored but flagged and excluded from impact totals. IPs are stored only as hashes.

## 7. Operating cost per 1,000 active users per month

Assumptions: 3 sessions per user, about 25 static requests per session, 4 photos scored per session on the device, 2 API calls for 30% of users.

| Item | Volume / month | Tier | Cost |
|---|---|---|---|
| Static assets (UI, WebAssembly, models) | about 75,000 | Workers static assets, free, unlimited | $0.00 |
| Worker API requests | about 600 | Workers Free, 100,000 requests/day | $0.00 |
| Turnstile checks | about 300 | Turnstile Free | $0.00 |
| D1 reads and writes | about 1,000 writes | D1 Free | $0.00 |
| Inference (about 12,000 scorings) | on user devices | no server GPU | $0.00 |
| **Total** | | | **$0.00** |

Scaling: past the free Worker quota, Workers Paid is $5 per month including 10 million requests, at most about $0.50 per 1,000 users at 10,000 users. Client-side inference means cost does not grow with photos scored.

Funds raised versus cost (illustrative assumptions, not a forecast): 3% of 1,000 users giving $3 is about $90 a month against about $0 cost; a pessimistic 1% giving $2 is about $20. Any funds raised are margin.

Care-goal figures in the fundraising demo ($0.50/day, so $15 for 30 days of care) are a demo assumption chosen for the prototype. They are not a measured or sourced cost of caring for a dog or cat.

## 8. Deployment and privacy

Static Vite build on Cloudflare Workers plus a small Worker for /api/*. First visit: about 6 MB runtime plus the 5.6 MB fast model; the 22 MB precise model loads on request. As a self-contained web component with no server inference, PetFinder.my could embed it as a "check your listing" step (Budget Deployment). Inference is on-device; only published cards and pledge metadata reach D1.

## 9. Limitations and ethics

- The appeal score is a relative ranking aid from noisy labels.
- The adoption model reflects 2019 Malaysian listings; outside Malaysia the form uses Selangor and says so.
- Tips and what-ifs are associations, not causal effects.
- Photos are squashed, not cropped; wide panoramas distort.
- Quality differs by species, so the outlook shows a probability with a band.

## 10. Licenses, data and links

- Code MIT; documentation CC BY 4.0; backbones Apache-2.0; onnxruntime-web MIT.
- No competition data is published; the repository holds weights and aggregate tables only. petfinder.my was never scraped. Demo photos are credited Wikimedia Commons files.
- Live demo: https://furframe.tungbengpx1.workers.dev/
- GitHub: https://github.com/tungbengpx1234-prog/Furframe
- Notebook: end-to-end training, validation and export notebook, attached under Project Files.
