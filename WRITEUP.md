# FurFrame: Share Your Pet's Photo to Help a Shelter Pet at Risk of a Long Wait

**Subtitle:** A shared card pairs your pet's photo with a shelter pet at high risk of waiting over 100 days, and invites a simulated gift.

## 1. Problem

A shelter's donate button does not say which pet needs attention most. Some pets wait far longer than others, and a visitor cannot tell which ones.

FurFrame starts from a photo of the owner's own pet. It turns that photo into a card, pairs the card with one shelter pet at high risk of waiting over 100 days, and lets the reader of the card help that pet. The card says in one line why that pet was picked.

## 2. How money moves

1. **Photo and card.** A pet owner adds up to six photos of their own pet, or taps a sample. The photos are scored on the device, and the photo model picks the best one for the card.
2. **Pairing.** The adoption model pairs the card with one pet still waiting at a demo rescue, with the fairness rule in section 3.
3. **Share.** The owner adds a small simulated gift or skips, then shares the card link. Either way the card keeps its waiting pet.
4. **Gift on the card.** The reader sees the waiting pet first, with one line on why it was picked and a short progress line. They choose an amount and press "Help feed Tessa (demo)".
5. **Receipt.** The page shows a simulated receipt, and the progress line updates.

**Who pays:** the reader of a shared card, or the owner. **Why:** their own pet's photo sits on a card that names one waiting pet. **Who receives:** in this demo, nobody; every gift is simulated and labeled so. In a real deployment the rescue or PetFinder.my would be the merchant of record and receive the money; FurFrame would only record which card and pet it was for.

**All money in this demo is test money. No real payment is processed.** The care goal of $0.50 a day, $15 for 30 days, is a demo assumption, not a measured cost of care.

A card says "Mochi is helping feed Tessa" only when a gift recorded with that card was not held; otherwise it says "Mochi met Tessa, who is still waiting."

## 3. The model decides who gets seen

The adoption model ranks listings by their probability of waiting over 100 days. We test how often its top pick from five listings truly waited that long.

| Pick 1 of 5 listings | Share waiting after 100 days | 95% CI |
|---|---:|---|
| Model | 52.8% | 49.8–55.9 |
| Age rule (oldest first) | 38.8% | 36.4–41.2 |
| Random pick | 28.2% | 26.2–30.7 |
| Model minus age rule (points) | 14.1 | 12.3–15.8 |

Choosing one of five listings, the model finds a long-waiting pet about 53% of the time, versus 39% for the age rule and 28% for a random pick. That is about 14 points ahead of the age rule. The 53% is choosing 1 of 5 listings. This comparison measures ranking by score, not the priority slot or the donation amount.

**Validation:** 14,993 listings from 5,595 rescuers, with five folds grouped by rescuer. One-in-five groups use each fold’s out-of-fold predictions; 95% intervals use a rescuer bootstrap conditional on these predictions.

Top-20% recall is the share of all long-waiting pets found in the selected fifth of listings.

| Top 20% of all listings | Share of all long-waiting pets found | 95% CI |
|---|---:|---|
| Model | 42.6% | 40.7–44.8 |
| Age rule | 28.7% | 26.6–31.2 |
| Random 20% (budget reference) | 20% | n/a |

Random selection finds about 20% of long-waiting pets at this selection budget; it is a design reference, with no CI.

**Fairness rule.** In each full block of five, the rule promotes an eligible pet aged 0–2 or 60+ months if the first four contain none and one remains. It does not guarantee a share of views or gifts. Such a card says "Shown by our fairness rule. The model often misses pets this age."

The line under the photo uses the calibrated band, for example "About 7 in 10 similar pets were still waiting after 100 days." Here "7 in 10" is the group of posts with similar risk. It describes past listings and claims nothing about gifts or adoptions.

## 4. Photo model

The photo model supports the flow: it scores the owner's photos on the device and picks the best one for the card. It does not choose the shelter pet.

| Photo appeal (Pawpularity, 5-fold GroupKFold) | CV RMSE | Spearman |
|---|---:|---:|
| Predict the mean (baseline) | 20.59 | n/a |
| 12 human photo flags, ridge (baseline) | 20.59 | 0.02 |
| Lite: EfficientNet-B0, int8 (default) | 18.55 | 0.38 |
| Pro: DINOv2-S, int8 (optional) | 17.94 | 0.46 |

The default model is about 5.6 MB and runs in the browser. Near-duplicate photos stay in the same fold. The score is a ranking aid from noisy labels, so the app never promises added points.

## 5. Error analysis

**Very young pets.** The clearest weakness is pets aged 0 to 2 months. When selecting the top 20% of all listings by score, the model finds only about 16% of long-waiting pets aged 0–2 months (16.3%, 95% CI 13.7–19.2). For ages 24–59 months the figure is 67.0%, and for ages 60+ months 48.1%. The fairness slot exists because of this gap but does not close it.

**Noisy labels.** A listing can close because the pet was adopted elsewhere, or stay open after adoption.

**Old data from one country.** The listings are from Malaysia in 2019 and may not carry over elsewhere or later.

**No causal claim.** The numbers show better ranking of long-waiting pets in held-out folds, not that showing those pets causes more gifts or adoptions.

## 6. Abuse safeguards

- **Bot check.** The Worker validates Turnstile tokens. Separate local/browser demo modes use a checkbox; the recorded local test stubs Turnstile.
- **Duplicate writes.** Each checkout carries an idempotency key. The same key again returns the original receipt without a second row; the same key with another amount or pet gets 409.
- **Held records.** Gifts sent too fast, with the honeypot filled, or as duplicates are stored but flagged and left out of the totals.
- **Rate limit.** Writes are limited per client, whose address is stored only as a hash.
- **Goal cap.** A gift above the remaining goal is capped, and its replay adds nothing.
- **Double click.** Pressing the donate button twice records one gift.

## 7. Cost and expected funds

Per 1,000 active users a month (assumed 3 sessions each, about 25 static requests and 4 on-device scorings per session), static assets, Worker, Turnstile and D1 stay in free tiers, so the total is **$0.00**. These 1,000 users are app users counted for infrastructure cost, not the 1,000 card readers in the funds table below. Above the free quota, Workers Paid is $5 a month.

1,000 card readers × 3% × $3 = $90 (illustration only). Every number in this table is an assumption.

| Scenario | Card readers | Share who give | Average gift | Funds per month |
|---|---:|---:|---:|---:|
| Low | 1,000 | 1% | $2 | $20 |
| Middle | 1,000 | 3% | $3 | $90 |
| High | 1,000 | 6% | $5 | $300 |

Break-even: at $0 hosting, any gift is above cost; if the $5 plan were needed, three $2 gifts would cover it (assumption). Nothing here is measured with real users or money. A shelter trial could compare valid donations per 1,000 card reads with the general donate button.

## 8. What is live, what is simulated

**Live:** on-device photo scoring and choice, the model's choice of waiting pet, the fairness rule, card publishing, the shared card and gift form, Turnstile, and the D1 ledger. **Simulated and labeled:** every gift, receipt and progress total; rescue names are fictional.

## 9. Links and licenses

- Demo: https://furframe.tungbengpx1.workers.dev/
- Code: https://github.com/tungbengpx1234-prog/Furframe (MIT)
- Notebook: training, validation and export notebook under Project Files
- Docs CC BY 4.0; backbones Apache-2.0; onnxruntime-web MIT. No competition data is published. Demo photos are credited Wikimedia Commons files.
- Photos uploaded in the video (new inputs, not the app's sample photos; resized copies from Wikimedia Commons):
  - Corgi puppy in a sweater: Rasik², [CC BY 4.0](https://creativecommons.org/licenses/by/4.0), [source](https://commons.wikimedia.org/wiki/File:3_month_old_Corgi_puppy_wearing_Dog_Sweater.jpg).
  - Black puppy: Mapep, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0), [source](https://commons.wikimedia.org/wiki/File:Dog_puppy.jpg).
  - Orange tabby cat on a couch: LauraDelga, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0), [source](https://commons.wikimedia.org/wiki/File:Orange_Tabby_Cat_sitting_on_a_couch.jpg).
