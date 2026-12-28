# FurFrame Photo Coach

Documentation license: CC BY 4.0. Code license: MIT. Entrant: Tung Luu, Kaggle tungluuvn, solo, Vietnam.

## Problem

Shelter volunteers write listings between other jobs. A dull photo or a thin description gets less attention, and attention is how a pet gets a visit. A donate button on its own does not tell the volunteer what to change, and it does not give a pet owner a reason to contribute. The volunteer needs a score they can act on in a few minutes, on a phone, without sending the photo to a server.

## Solution

FurFrame is that coach. The volunteer uploads up to five photos and fills species, age, breed, health, fee, and a description. The browser returns an appeal score from 0 to 100, twelve composition flags with short retake tips, a calibrated chance of adoption within 30 days, and a wait band. They retake or pick another photo and the page shows the new numbers beside the previous ones. They can download an adoption card or publish a small share page with a sponsor button.

A pet owner uses the same coach and can open a Portrait Pack: a center-focus photo and two posters, drawn on the device, behind a pay-what-you-want form suggested at $2 to $3. A supporter who opens a shared card can pledge $1, $3, or $5 a month toward that pet's care. Judges use `/judges` with no account.

## Who pays, and what is simulated

Two payers, both meant for rescues. Owners pay what they want for the Portrait Pack. Supporters pledge a small monthly amount tied to one pet. In a production deployment the shelter or PetFinder.my would be the merchant of record, and the gift would land in that organization's existing account. This app would only record which pet the gift was for.

**On this demo, no money moves.** Checkout, pledges, receipts, and the impact ledger are simulated and labeled on every page. Rescue names are fictional. The test card `4242 4242 4242 4242` is checked in the browser and never sent. Writes require a bot check (Cloudflare Turnstile when configured, otherwise an on-page person checkbox), a same-origin check, a 10-write / 10-minute limit, a honeypot, and a form token. Submits under two seconds, duplicates, and honeypot hits are stored and excluded from the public totals. The IP is hashed.

## Models in the product

The fast photo model is EfficientNet-B0 with a ridge appeal head, twelve flag heads, and ImageNet dog/cat mass. It is the default, about 5.6 MB, int8. The precise model is DINOv2-S, about 22 MB, loaded only if the person asks. Adoption is LightGBM on 39 features the volunteer can actually type, plus the fast model's outputs on the cover photo. A TF-IDF ridge turns the description into one number. Empty text returns the intercept. There is no paid language-model API.

Preprocessing matches training: EXIF orientation, the whole frame squashed to 224×224 with no crop, RGB divided by 255. If dog and cat probabilities add to less than 0.30 the page warns. Under 0.10 it says no dog or cat was found. It does not block, because some real pets scored near 0.02. The Eiffel Tower sample exists so a judge can see that warning. Appeal on a non-pet photo is not meaningful.

What-if tips rerun the adoption model with one edit, such as fee zero, sterilized yes, or a longer description, and show the change in the 30-day chance. They do not rewrite the form. They are associations from a 2019 Malaysian dataset, not proof that the edit causes an adoption.

## Validation

Photo appeal used 5-fold GroupKFold on 9,912 photos, keeping near-duplicate pairs in the same fold. Predicting the mean scores RMSE 20.59. Twelve flags alone also score 20.59, Spearman 0.02, so the coach never says a flag is worth a number of points. The fast model scores RMSE 18.58 and Spearman 0.38. The precise model scores 17.92 and 0.46. Flag mean ROC-AUC is 0.864 and 0.914. The 2021 winning ensembles were about 16.8 RMSE. These view-based labels are noisy.

The only flag associations that cleared a 95% interval were blur, about −3.8 points, face, about +2.5, and eyes, about −2.5. Eyes being visible did not raise appeal. Those numbers are reported as associations. The action in the product is to retake and read the new score.

Adoption used 5-fold StratifiedGroupKFold by RescuerID on 14,993 listings. A class prior has AUC 0.50 and QWK 0. A logistic baseline has AUC 0.636 and QWK 0.216. The shipped model has AUC 0.704, Brier 0.219, log loss 1.389, and QWK 0.348, or 0.392 with nested rounding thresholds. Dogs 0.378, cats 0.304. Raw ECE on the 30-day probability is 0.023. Nested isotonic calibration brings it to 0.0029. The 2019 leaderboard near 0.45 QWK used rescuer counts and external vision text this app does not have.

Browser parity on 50 images, onnxruntime-web 1.20.1, wasm, one thread: fast-model appeal mean absolute difference 0.37 versus fp32 (max 1.27) at about 71 ms in Node; precise model mean 0.20 (max 0.51) at about 509 ms. LightGBM probabilities match Python within 4e-7. The text score matches within 1e-6. Canvas resampling can move a score by about a point relative to PIL. The Labrador sample is about 45 on the fast model, with a high dog probability.

The end-to-end Kaggle notebook reproduces training, validation and export. The repository has weights and aggregate tables only. No competition photos, no competition rows, and no scrape of petfinder.my. Demo photos are CC-licensed Wikimedia files, attributed on the site.

## Cost

Per 1,000 active users a month, assuming three sessions, about 25 static requests a session, four photos scored on the device, and two API calls for 30% of users: static hosting $0, Worker and Turnstile and D1 inside free tiers $0, inference $0. **About $0.00.** Above the free Worker quota the paid plan is $5 a month. An illustrative guess, not a forecast: 3% of users giving $3 is about $90, and 1% giving $2 is about $20, against about $0 cost.

Care-goal figures in the fundraising demo ($0.50/day, so $15 for 30 days of care) are a demo assumption chosen for the prototype. They are not a measured or sourced cost of caring for a dog or cat.

## Deployment and limits

The site is a static app plus a Worker that only handles `/api/*`. Models are cached in the browser. The live URL is https://furframe.tungbengpx1.workers.dev/, intended to stay up through judging, about May 2027, with no paid plan required at demo volume.

Limits: the photo score is a noisy attention signal, not a verdict. The adoption model reflects 2019 Malaysia, with fees in ringgit and a Selangor default outside Malaysia, which the form discloses. Very wide photos are squashed, not cropped, and the page says so. HEIC files that the browser cannot decode ask for a JPEG or PNG. Pro mode has no pet-gate outputs, so the warning always comes from the fast model.

## Links

- Live app: https://furframe.tungbengpx1.workers.dev/
- Source: https://github.com/tungbengpx1234-prog/Furframe
- Notebook: end-to-end training and export notebook attached to the Kaggle Writeup.
