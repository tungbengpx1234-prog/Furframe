# FurFrame Photo Coach: demo video script and shot list

Target length: about 2:20 (limit 3:00). Format: 1920x1080, 30 fps, English narration (TTS) plus burned-in captions.
Assembled draft: `furframe_demo.mp4` (see that file). Screen footage is the live site https://furframe.tungbengpx1.workers.dev/ recorded with headless Chrome.
Demo photos are CC-licensed Wikimedia Commons files (credited on the site), not competition images.

| # | Time | Visual | Narration / caption |
|---|---|---|---|
| 1 | 0:00-0:08 | Cover image | Shelter volunteers write pet listings between other jobs, usually on a phone. |
| 2 | 0:08-0:20 | Landing page, slow scroll | FurFrame Photo Coach scores a shelter photo before it is published, explains why, and helps the volunteer improve it. Everything runs in the browser. |
| 3 | 0:20-0:40 | Click "Try the Labrador sample"; results appear | One click loads a sample pet. The fast model, EfficientNet-B0 in int8, scores appeal, twelve composition flags, and a pet check, in about a tenth of a second on this device. |
| 4 | 0:40-0:55 | Results panel: adoption outlook and what-if list | The adoption model estimates the chance of adoption within 30 days, calibrated, with a likely wait band, and reruns itself with single edits to show what might help. |
| 5 | 0:55-1:08 | Tick "Pro mode", rescore | Optional precise mode loads DINOv2-S, which is more accurate in cross-validation, only when asked. |
| 6 | 1:08-1:25 | "Score the spaniel and compare"; delta banner | Retake, rescore, compare. The app shows the real change, for example appeal 45.6 to 53.1, and never promises a point bonus for a flag. |
| 7 | 1:25-1:40 | Adoption card page with Turnstile widget | The adoption card can be downloaded, or published as a share link after a Cloudflare Turnstile bot check. |
| 8 | 1:40-1:55 | Portrait Pack page with simulated checkout form | Pet owners can unlock a Portrait Pack, pay what they want. Supporters can pledge monthly for one pet. Both are meant for rescues. Payments here are simulated. |
| 9 | 1:55-2:08 | Impact page | The impact page totals the simulated ledger, leaves out bot-flagged records, and explains who would receive real money: the shelter or PetFinder.my. |
| 10 | 2:08-2:22 | Validation slide (tables from metrics.json) | Validated with grouped cross-validation: appeal RMSE 18.58 for the fast model and 17.92 for precise, against 20.59 for the mean baseline; adoption AUC 0.704 against 0.636 for logistic regression. |
| 11 | 2:22-2:32 | Cost and links slide | Cost is about zero dollars per thousand users a month within Cloudflare free tiers, with no GPU bill. Try it at furframe.tungbengpx1.workers.dev. |

## Upload notes
- Upload to YouTube as public or unlisted (as the rules allow), then add the link to the Kaggle Writeup media gallery.
- Suggested YouTube title: "FurFrame Photo Coach - PetFinder.my AI Fur Good demo".
- Suggested description: "In-browser listing coach for shelter volunteers. Live demo: https://furframe.tungbengpx1.workers.dev/ . Code (MIT): https://github.com/tungbengpx1234-prog/Furframe . Payments in the demo are simulated."
