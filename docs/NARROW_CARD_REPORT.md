# Narrow /card report

Branch: `grok/fundraising-narrow-card`  
Start: `844aa95fa6ac2bd8ee7bfdab3da12f197f8c8e17` (easier to delete from than round-3 `a3c2ae3`)  
Implementation commit: `49ac6b31b7ce8f3f1e2e81f51ed268420444a43f`  
Decision: Claude, tung-ai-lab issue #18 comment 8104140216  
Codex HOLD: comment 8103721811 (P1 amount lock: form still read after await)

Local fixtures only. No deploy, no real payment, no merge to main.

## Line counts

| File | 844aa95 (start) | a3c2ae3 (round 3) | After narrowing |
| --- | ---: | ---: | ---: |
| `src/app.ts` | 2728 | 2910 | 2589 |
| `src/money.ts` | 709 | 809 | 688 |

Both files are shorter than the start commit. `app.ts` dropped the card redraw queue, photo switcher, and in-card pet switch. `money.ts` dropped token prefetch, retry hosts, and post-await amount reads.

## Removed features

- Change photo on `/card`
- Photo switcher on `/card`
- Show me another pet on `/card` (moved to `/start`)
- Button locks and the 10 s busy timer (never present on 844aa95; not reintroduced)
- Render / redraw queue (`requestCardRedraw`, coalesced paints)
- Per-pet receipt restore (`lastGiftReceipt`)
- Two-step skip (`Skip` then `Publish free share link`); skip now freezes, removes the form, and publishes

`/card` now has one photo and one waiting pet chosen on `/start`, plus a plain **Start over** link.

## Click and send

Help feed, in the click, with no `await` first:

1. Freeze pet, image, waitBand, amount, contributor name, idempotency key
2. Remove the form
3. Show `Sending $3 to feed Tessa… (demo)` with the frozen amount and pet

`sendFrozenCardRecord` receives only that record. It does not read the DOM or page state. Form tokens are fetched inside that send. The server holds writes whose token is younger than 2 s, so send waits out that age after fetching a fresh token.

On error the form returns with the old amount and: `We could not record your demo gift. Nothing was charged. Try again.`

On success the receipt and card render from the same record. Another gift needs Start over.

Skip uses the same freeze / remove-form / publish path.

## Tests

Codex `$3` / `$15` cases in `tests/narrow-card-amount.test.ts`:

| Case | 844aa95 unfixed build | After narrowing |
| --- | --- | --- |
| Token retry held after one Help feed click at $3; radio moved to $15 | **red**: checkout sent `1500` | **green**: checkout sent `300`; form gone so the radio cannot change |
| Token already ready; click at $3 | green: `300` | green: `300` |

Existing CI tests that still apply were kept. Updates:

- Fundraising browser tests now choose the waiting pet on `/start`, expect no in-card switcher, and treat skip as one click
- Network checkout failure now expects the restored form and the new error sentence
- Round-2 photo/pet race cases were removed with a note in `tests/round2-race.test.ts`; double-click and skip remain
- Round-3 lock, 10 s timeout, and receipt-history tests were not on 844aa95, so they were not carried forward

`npx tsc --noEmit`: pass  
`npm run build`: pass  
`npm test`: **54 pass, 0 fail, 0 skip**

## Codex round 1 fixes

Review: tung-ai-lab issue #18 comment 8105061419. Content pin for this fix: `16d47b6bb88d8145bf74e64bc8661aaf7811d6ed`.

P1: gift/skip completion now checks the card generation before writing `cardOutcome`. A finished gift A still updates Nori’s funded total, and card B after Start over still mounts Help feed and Skip.

P2: Skip still sends amount 0. The form amount selected before Skip is captured separately and restored on both HTTP 500 and throw.

Red then green: `tests/narrow-card-r2.test.ts` (P1 gift, P1 skip, P2 500, P2 throw).

After these fixes: `src/app.ts` 2591 lines, `src/money.ts` 689 lines. `npm test`: **59 pass, 0 fail, 0 skip**.

## Open items

- After a successful gift or skip, `/card` has no second gift form; Start over is required
- Fresh form tokens wait out the server 2 s too-fast window inside send, so the sending line stays up for that wait
- Idempotency key is frozen on the client record; the current checkout API still keys off the one-time form token
- No PR, no merge, no deploy from this round
