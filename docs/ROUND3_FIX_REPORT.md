# Round 3 fix report

Branch: `grok/fundraising-round3`  
Base: `844aa95fa6ac2bd8ee7bfdab3da12f197f8c8e17`  
Implementation commit: `1c4e3783248f7fa92d51eaebc6a3920883e536f7`  
Report SHA commit: `e1a15455a913248b211b0de70417326937632ffd`  
Review source: Codex round-2 report at that SHA (CHƯA ĐẠT: 1 P1, 2 P2).  
Design: Claude round-3 lock, immediate text, frozen gift record, receipt-on-that-pet, one-time publish token.

This round used local fixtures only. No deploy, no real payment, no production API.

## Red tests first

`tests/round3-race.test.ts` was added and run against the unfixed `844aa95` build. Six Codex/design cases failed before any product change:

| Case | Unfixed result |
| --- | --- |
| P1 pending pet consent | After Next with `fonts.ready` held, panel still said Marigold |
| P1 photo neighbourhood | No “Updating your card…” and contribute stayed enabled |
| P2a receipt history | After Nori receipt, held Iris checkout, switch toward Clove: status still named Nori |
| P2a other completion order | Same stale Nori receipt |
| P2b delayed token renewal | Second publish reused the first token; fixture returned 400 |
| Lock timeout | Contribute was not locked during a held render |

The neighbourhood Skip→Publish case already passed on the unfixed build when token renewal was not delayed.

## Codex items

### P1 — visible confirm text lagged the gift recipient

**Bug:** Next changed `waitingPetIndex` immediately. Panel, legend, and “Help feed Marigold” stayed until canvas/fonts finished. Submit read the new pet, so checkout sent `wait-nori`.

**Change:**
- On “Show me another pet”, pet name, funded amount, legend, button label, and card sentence update in that click (`commitVisiblePetChrome`).
- Submit freezes the pet at click and refuses if the visible name or button name does not match.
- While the card is rendering, contribute stays disabled.

**Test:** `tests/round3-race.test.ts` P1 pending-consent case, plus photo-change neighbourhood.

**Result:** Green. Browser check: Tessa → Bobby updated name, legend, and button in the same click; receipt named Bobby.

### P2a — receipt and waitBand were not one frozen gift

**Bug:** After a Nori receipt, a later Iris checkout could leave “helping feed Nori” on screen. Card POST used the waiting pet currently shown, so Nori’s card got `about 4 in 10` and Iris’s got `about 3 in 10`.

**Change:**
- Checkout and publish freeze pet id, name, waitBand, photo, and amount at click.
- Gift cards take `waitBand` from the gifted pet (`waitRateInTen(giftPet.pWait100)`), not from the pet on screen.
- Receipt is stored with `waitingPetId` and shown only on that pet’s screen.

**Test:** P2a receipt-history case and the second completion-order case. Both keep Nori then Iris history.

**Result:** Green. Nori card band is `about 5 in 10`; Iris card band is `about 4 in 10`. Receipt for Nori/Iris is hidden on Clove.

### P2b — delayed token renewal reused a one-time token

**Bug:** After a successful publish, renewal `GET /api/form-token` was fire-and-forget. Skip→Publish could resend the used token, get 400, and re-enable with no clear message.

**Change:** Publish clears the used token, waits for the new token, and keeps publish locked until that token arrives. Failure shows “Could not publish the share card. Try again.”

**Test:** P2b delayed-renewal case, plus Skip→Publish after a finished gift.

**Result:** Green. Second publish does not reuse the first token. After the held renewal is released, a later publish succeeds with a new token.

## Claude requirements

| Requirement | Change | Test | Result |
| --- | --- | --- | --- |
| 1. Text now, image later | Pet/photo click updates name, amount, button, form, sentence immediately; canvas follows | P1 + photo neighbourhood; fundraising test (3) | Green |
| 2. Lock while busy | Disable contribute, publish, download, change-photo, change-pet; show “Updating your card…”; unlock on finish/error; after 10s unlock with a friendly error | P1 lock asserts; 10s timeout case; browser throttle check | Green |
| 3. One frozen gift record | Freeze at click; receipt and share card read that record | P2a waitBand + receipt | Green |
| 4. Receipt only on that pet | Hide when switching away; show again if the user returns | P2a; updated round-2 pet-switch asserts | Green |
| 5. One-time publish token | Re-enable publish only after the new token arrives | P2b | Green |
| Invariant: button name = gift recipient | Immediate labels + click-time freeze + mismatch guard | P1 | Green |

## Existing tests

CI on `844aa95` was 55/55. Round 3 adds 8 node tests (1 parent + 7 cases), so the suite is now 63.

Round-2 race tests and the Claude fonts-race browser test clicked change-pet/change-photo while checkout or gift redraw was held. Round 3 locks those buttons in that window, so those tests now assert the lock, wait until idle, then finish the same photo/pet and publish checks. Pet-switch receipt asserts now expect the receipt to hide on the other pet’s screen, matching requirement 4.

`npm test` after the fix: **63 pass, 0 fail, 0 skip**.  
`npx tsc --noEmit`: pass.  
`npm run build` (tsc + Vite + server bundle): pass.

## Neighbourhood

- Photo change while render is held: pressed state updates immediately; contribute stays locked until the image finishes.
- After a finished gift, Skip→Publish uses a fresh token.
- Double-click still records one gift (round-2 regression).
- Returning to the gifted pet shows that pet’s receipt again.

## Not changed / limits

- No merge to main, no deploy, no PR from this round unless a later instruction asks for one.
- Rate-limit 429 still uses the generic publish error. The message is visible; it does not name the rate limit.
- Held duplicate/too-fast gifts still use the existing held-receipt copy.
- Why-this-pet reasons refresh when the canvas paint finishes, not in the same click as the name/button.

## Browser check

Local production server, simulated ledger only. Desktop and 390px: pet switch updated Bobby’s labels immediately, showed “Updating your card…”, locked the five controls, then unlocked. Gift receipt named Bobby. Switching to Marigold hid Bobby’s receipt. Two Skip→Publish cycles produced two share links.
