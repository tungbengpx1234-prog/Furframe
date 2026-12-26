import { COLORS, DEFAULT_STATE, RESCUES, STATES, breedsFor, defaultBreed, rescueName, type RescueId } from "../shared/codes";
import {
  explainWaitingPet,
  formatAgeMonths,
  formatMoney,
  goalCentsForDaily,
  DEFAULT_DAILY_COST_CENTS,
  photoGapLabel,
  selectWaitingOrder,
  waitRateInTen,
  waitRateSentence,
  type WaitingPet,
} from "../shared/fundraising";
import { descWords, nonLatinNote } from "../shared/text";
import {
  CLASS_LABELS,
  flagNotes,
  flagTips,
  photoGeometryNotes,
  type FlagTip,
  type ListingInput,
} from "../shared/scoring";
import { h, pct, points } from "./dom";
import { decodeImage, jpegDataUrl, tensorFromBitmap } from "./ml/images";
import {
  gateMessage,
  loadPrep,
  runWhatIfs,
  scoreAdoption,
  scoreLite,
  scorePro,
  type Outlook,
  type PhotoRead,
} from "./ml/engine";
import {
  loadImpact as loadImpactData,
  loadWaitingPets,
  localCard,
  localWaitingPetById,
  saveLocalRescuePet,
} from "./browser-ledger";
import { clearMoneyWidgets, mountFundraisingForm, mountMoneyForm } from "./money";
import { adoptionCardLabel, adoptionCardLines, drawAdoptionCard, drawEnhanced, drawPoster, type AdoptionCardText } from "./render";
import { CREDITS, SAMPLES, type Sample } from "./samples";

type Decoded = Awaited<ReturnType<typeof decodeImage>>;

const STALE_MESSAGE =
  "The cover photo, the photos, or the listing changed after the last score. The earlier score is no longer attached to this cover. Score again on this device to see the new result.";

const STALE_CARD_STORY = "Not scored yet. Score this cover again in the coach to put its own result on the card.";

type Photo = {
  id: string;
  name: string;
  width: number;
  height: number;
  displayUrl: string;
  revoke: boolean;
  bitmap: ImageBitmap;
  tensor: Float32Array;
};

type StartPhoto = Photo & { lite?: PhotoRead };
type PhotoScore = { id: string; lite: PhotoRead; pro?: PhotoRead };

type WhatIfRow = { title: string; detail: string; p30: number; delta: number };

type Result = {
  photos: PhotoScore[];
  coverId: string | null;
  outlook: Outlook;
  appeal: number | null;
  percentile: number | null;
  flags: number[] | null;
  flagOrder: string[];
  petProb: number | null;
  tips: FlagTip[];
  notes: string[];
  whatIfs: WhatIfRow[];
  timings: string;
  pro: boolean;
};

const LINKS: [string, string][] = [
  ["/", "Home"],
  ["/start", "Start"],
  ["/card", "Card"],
  ["/rescue", "Rescue"],
  ["/coach", "Coach"],
  ["/impact", "Impact"],
  ["/judges", "Judges"],
];

function blankListing(): ListingInput {
  return {
    name: "",
    species: 1,
    ageMonths: 12,
    breed1: 307,
    breed2: 0,
    gender: 1,
    color1: 2,
    color2: 0,
    color3: 0,
    size: 2,
    fur: 1,
    vaccinated: 3,
    dewormed: 3,
    sterilized: 3,
    health: 1,
    quantity: 1,
    fee: 0,
    state: DEFAULT_STATE,
    videoAmt: 0,
    photoAmt: 1,
    description: "",
  };
}

export class App {
  photos: Photo[] = [];
  cover = 0;
  listing = blankListing();
  pro = false;
  result: Result | null = null;
  previous: Result | null = null;
  busy = false;
  status = "Add a photo, or try a sample. Scoring runs on this device.";
  /** Monotonic generation counter for in-flight score() calls (guards async P1 races). */
  private scoreGen = 0;
  /** Bumped on every page render so an in-flight card paint cannot write into a page that was replaced. */
  private cardPageGen = 0;
  private cardDrawing = false;
  private cardRedrawQueued = false;
  private cardPreview: HTMLElement | null = null;
  private cardRestore: { focusId?: string; announcePet?: boolean } | undefined;
  /** Last simulated donation receipt, kept so a rebuilt form still shows the pet that received the gift. */
  private lastGiftReceipt: { text: string; cardPath: string | null; waitingPetId: string } | null = null;
  /** Nested busy count: render, contribute, publish, or token renewal. */
  private cardBusyCount = 0;
  private cardBusyTimer: ReturnType<typeof setTimeout> | null = null;
  private cardBusyTimedOut = false;
  private cardBusyError = "";
  /** Photos, cover, listing, and mode exactly as they were when `result` was computed. */
  private scoredKey: string | null = null;
  /** Listing exactly as it was when `result` was computed, to tell listing edits apart from photo changes. */
  private scoredListing: string | null = null;
  /** Photo ids and cover when `result` was computed. */
  private scoredPhotos: string | null = null;
  /** Error from loading a sample, shown on whichever page is open. */
  sampleError = "";
  /** Active flow mode so /card serves both the new /start flow and the existing /coach flow cleanly. */
  flowMode: "fundraising" | "coach" = "coach";
  startPhotos: StartPhoto[] = [];
  startSelectedId: string | null = null;
  startPetName = "";
  startBusy = false;
  startStatus = "Add 2 to 6 photos of your pet, or try sample photos. Scoring runs on this device.";
  startError = "";
  startRetryKind: "score" | "upload" | null = null;
  /** True after on-device scoring failed, until the next scoring attempt succeeds or starts. */
  startScoreFailed = false;
  /** Waiting pets that received a recorded (not held) simulated gift in this session. */
  private fundedWaitingPetIds = new Set<string>();
  waitingPets: WaitingPet[] = [];
  waitingPetsLoaded = false;
  waitingPetsError = "";
  waitingPetIndex = 0;
  rescueStatus = "";
  rescueBusy = false;

  constructor(private root: HTMLElement) {
    try {
      const saved = sessionStorage.getItem("furframe-listing");
      if (saved) this.listing = { ...blankListing(), ...JSON.parse(saved) };
    } catch {
      /* keep the blank listing */
    }
    this.root.addEventListener("click", (event) => {
      const link = (event.target as Element | null)?.closest?.("a[href]");
      if (!(link instanceof HTMLAnchorElement)) return;
      const href = link.getAttribute("href") || "";
      if (!href.startsWith("/") || href.startsWith("//")) return;
      if (link.hasAttribute("download")) return;
      event.preventDefault();
      this.go(href);
    });
    window.addEventListener("popstate", () => this.render(location.pathname, true));
  }

  start() {
    this.render(location.pathname || "/", true);
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("/sw.js").catch(() => undefined);
    }
  }

  go(path: string) {
    if (location.pathname !== path) history.pushState({}, "", path);
    this.render(path, true);
  }

  render(path = location.pathname, focusHeading = false) {
    this.cardPageGen++;
    this.cardRedrawQueued = false;
    this.cardRestore = undefined;
    this.cardBusyCount = 0;
    this.cardBusyTimedOut = false;
    this.cardBusyError = "";
    this.clearCardBusyTimeout();
    clearMoneyWidgets();
    const page = this.page(path);
    this.root.replaceChildren(this.shell(path, page));
    const heading = this.root.querySelector("h1");
    if (focusHeading && heading instanceof HTMLElement) {
      heading.tabIndex = -1;
      heading.focus();
    }
    if (path === "/coach") this.paintPhotos();
    if (path === "/start") this.paintStartPhotos();
  }

  private shell(path: string, page: HTMLElement): HTMLElement {
    const navId = "primary-nav";
    const nav = h(
      "nav",
      { id: navId, class: "nav", "aria-label": "Primary" },
      ...LINKS.map(([href, label]) =>
        h("a", { href, class: path === href ? "nav-link is-current" : "nav-link", "aria-current": path === href ? "page" : undefined }, label),
      ),
    );
    const menuBtn = h(
      "button",
      {
        type: "button",
        id: "nav-toggle",
        class: "nav-toggle",
        "aria-expanded": "false",
        "aria-controls": navId,
        onClick: () => {
          const open = nav.classList.toggle("is-open");
          menuBtn.setAttribute("aria-expanded", open ? "true" : "false");
          menuBtn.textContent = open ? "Close" : "Menu";
        },
      },
      "Menu",
    );
    const header = h(
      "header",
      { class: "top" },
      h("a", { class: "brand", href: "/" }, h("span", { class: "brand-mark", "aria-hidden": "true" }, "Ff"), h("span", {}, "FurFrame")),
      menuBtn,
      nav,
    );
    header.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && nav.classList.contains("is-open")) {
        nav.classList.remove("is-open");
        menuBtn.setAttribute("aria-expanded", "false");
        menuBtn.textContent = "Menu";
        menuBtn.focus();
      }
    });
    return h(
      "div",
      { class: "frame" },
      h("a", { class: "skip", href: "#main" }, "Skip to content"),
      h("div", { class: "demo-bar" }, "Simulated demo. Sponsorship and the Portrait Pack do not move real money."),
      h(
        "p",
        { id: "app-status", class: this.sampleError ? "status warning" : "status", role: "status", "aria-live": "polite", tabindex: "-1" },
        this.sampleError,
      ),
      header,
      h("main", { id: "main" }, page),
      h(
        "footer",
        { class: "foot" },
        h("p", {}, "Photos are scored on your device. A photo is uploaded only if you publish a share card."),
        h("p", {}, h("a", { href: "/privacy" }, "Privacy"), " · ", h("a", { href: "/how-it-works" }, "How it works"), " · Code MIT · Docs CC BY 4.0"),
      ),
    );
  }

  private page(path: string): HTMLElement {
    if (path === "/") return this.home();
    if (path === "/start") return this.startPage();
    if (path === "/rescue") return this.rescuePage();
    if (path === "/coach") return this.coach();
    if (path === "/card") return this.cardPage();
    if (path === "/portrait") return this.portraitPage();
    if (path === "/impact") return this.impactPage();
    if (path === "/how-it-works") return this.howPage();
    if (path === "/judges") return this.judgesPage();
    if (path === "/privacy") return this.privacyPage();
    if (path.startsWith("/c/")) return this.sharePage(path.slice(3));
    return this.home();
  }

  private home(): HTMLElement {
    return h(
      "section",
      { class: "hero" },
      h("p", { class: "kicker" }, "PetFinder.my AI Fur Good · Simulated demo"),
      h("h1", {}, "Turn your pet's best photo into a month of care for a pet still waiting."),
      h(
        "p",
        { class: "lede" },
        "Add a few photos. FurFrame picks the strongest one on your device, makes a card, and introduces you to a rescue animal likely to wait.",
      ),
      h(
        "div",
        { class: "actions" },
        h("a", { class: "button", href: "/start", id: "home-add-photos" }, "Add my pet's photos"),
        h(
          "button",
          {
            class: "button button-quiet",
            type: "button",
            id: "home-try-samples",
            onClick: () => void this.openStartWithSamples(),
          },
          "Try it with sample photos",
        ),
      ),
      h("p", { class: "small-link" }, h("a", { href: "/rescue", id: "home-rescue-link" }, "I work with a rescue")),
      h(
        "ol",
        { class: "steps" },
        h("li", {}, h("strong", {}, "Pick"), " your strongest photo on this device. Nothing is uploaded unless you publish a card."),
        h("li", {}, h("strong", {}, "Meet"), " one rescue animal likely to wait, with a transparent 30-day care goal."),
        h("li", {}, h("strong", {}, "Share"), " your pet's card for free, or send a simulated care gift."),
      ),
      h(
        "div",
        { class: "home-grid" },
        this.noteCard("Always free to download", "Your pet's portrait card is never locked behind a payment button."),
        this.noteCard("Fairness rule included", "1 in every 5 introductions is reserved for 0–2 month or 60+ month pets, set by people because the model under-detects those groups."),
        this.noteCard("For rescues", "Rank waiting listings by likelihood to wait and coach retake photos in the browser."),
      ),
    );
  }

  private startPage(): HTMLElement {
    const fileInput = h("input", {
      id: "start-file-input",
      type: "file",
      accept: "image/*",
      multiple: "true",
      "aria-label": "Add 2 to 6 photos of your pet",
    }) as HTMLInputElement;
    fileInput.addEventListener("change", () => {
      if (fileInput.files?.length) void this.addStartFiles(fileInput.files);
      fileInput.value = "";
    });

    const nameInput = h("input", {
      id: "start-pet-name",
      type: "text",
      maxlength: "40",
      value: this.startPetName,
      placeholder: "e.g. Sunny",
    }) as HTMLInputElement;
    nameInput.addEventListener("input", () => {
      this.startPetName = nameInput.value;
    });

    const continueBtn = h(
      "button",
      {
        type: "button",
        class: "button",
        id: "start-continue",
        disabled: this.startPhotos.length === 0 || this.startBusy ? "true" : undefined,
        onClick: () => {
          this.flowMode = "fundraising";
          this.go("/card");
        },
      },
      "Continue to card",
    );

    return h(
      "section",
      { class: "stack" },
      h("div", { class: "page-head" },
        h("h1", {}, "Pick your pet's strongest photo"),
        h("p", {}, "Add 2 to 6 photos (or 1 photo to skip comparison). FurFrame ranks them on your device."),
      ),
      h("p", { class: "hint", id: "start-privacy-note" }, "Your photos stay on this device unless you publish a card."),
      h("label", { class: "field" }, "Your pet's name", nameInput),
      h(
        "div",
        { class: "drop" },
        h("label", { class: "field" }, "Add photos (2–6 recommended, up to 6)", fileInput),
        h(
          "div",
          { class: "actions" },
          h(
            "button",
            {
              type: "button",
              class: "button button-quiet",
              id: "start-try-samples",
              onClick: () => void this.addStartSamplePair(),
            },
            "Try it with sample photos",
          ),
        ),
      ),
      h(
        "p",
        { id: "start-status", class: this.startError ? "status warning" : "status", role: "status", "aria-live": "polite" },
        this.startError || this.startStatus,
      ),
      h("div", { id: "start-retry-host" }),
      h("div", { id: "start-gap-host" }),
      h("div", { id: "start-grid", class: "start-grid" }),
      h("div", { class: "actions" }, continueBtn),
    );
  }

  private async openStartWithSamples() {
    this.flowMode = "fundraising";
    if (!this.startPetName) this.startPetName = "Sunny";
    this.go("/start");
    await this.addStartSamplePair();
  }

  private async addStartSamplePair() {
    this.flowMode = "fundraising";
    if (!this.startPetName) this.startPetName = "Sunny";
    this.startError = "";
    this.startRetryKind = null;
    this.startStatus = "Loading sample photos…";
    this.paintStartPhotos();
    for (const id of ["labrador", "spaniel"]) {
      const sample = SAMPLES.find((s) => s.id === id);
      if (!sample) continue;
      if (this.startPhotos.length >= 6) break;
      try {
        const loaded = await this.decodeSample(sample);
        this.startPhotos.push({
          id: crypto.randomUUID(),
          name: sample.label,
          width: loaded.decoded.width,
          height: loaded.decoded.height,
          displayUrl: loaded.decoded.displayUrl,
          revoke: loaded.decoded.revoke,
          bitmap: loaded.decoded.bitmap,
          tensor: loaded.tensor,
        });
      } catch (err) {
        this.startError = `Could not load sample photo (${sample.label}): ${err instanceof Error ? err.message : "network error"}.`;
        this.paintStartPhotos(() => void this.addStartSamplePair());
        return;
      }
    }
    await this.scoreStartPhotos();
  }

  private async openStartWithSingleSample(id: string) {
    this.flowMode = "fundraising";
    this.go("/start");
    await this.addSingleStartSample(id);
  }

  private async addSingleStartSample(id: string) {
    const sample = SAMPLES.find((s) => s.id === id);
    if (!sample) return;
    if (this.startPhotos.length >= 6) {
      this.startStatus = "Up to 6 photos can be compared at once. Remove one to add another.";
      this.paintStartPhotos();
      return;
    }
    this.flowMode = "fundraising";
    if (!this.startPetName && sample.id !== "eiffel") this.startPetName = sample.listing.name;
    this.startError = "";
    this.startRetryKind = null;
    this.startStatus = `Loading ${sample.label}…`;
    this.paintStartPhotos();
    try {
      const loaded = await this.decodeSample(sample);
      this.startPhotos.push({
        id: crypto.randomUUID(),
        name: sample.label,
        width: loaded.decoded.width,
        height: loaded.decoded.height,
        displayUrl: loaded.decoded.displayUrl,
        revoke: loaded.decoded.revoke,
        bitmap: loaded.decoded.bitmap,
        tensor: loaded.tensor,
      });
    } catch (err) {
      this.startError = `Could not load ${sample.label}: ${err instanceof Error ? err.message : "network error"}.`;
      this.paintStartPhotos(() => void this.addSingleStartSample(id));
      return;
    }
    await this.scoreStartPhotos();
  }

  private async addStartFiles(files: FileList) {
    this.flowMode = "fundraising";
    this.startError = "";
    this.startRetryKind = null;
    const room = 6 - this.startPhotos.length;
    if (room <= 0) {
      this.startStatus = "Up to 6 photos can be compared at once. Remove one to add another.";
      this.paintStartPhotos();
      return;
    }
    const picked = Array.from(files).slice(0, room);
    const failed: string[] = [];
    for (const file of picked) {
      try {
        const decoded = await decodeImage(file);
        const tensor = tensorFromBitmap(decoded.bitmap);
        this.startPhotos.push({
          id: crypto.randomUUID(),
          name: file.name || "Photo",
          width: decoded.width,
          height: decoded.height,
          displayUrl: decoded.displayUrl,
          revoke: decoded.revoke,
          bitmap: decoded.bitmap,
          tensor,
        });
      } catch {
        failed.push(file.name || "that image");
      }
    }
    if (failed.length) {
      this.startError = `Could not read ${failed.join(", ")}. Try a JPEG or PNG.`;
      this.startRetryKind = "upload";
    }
    if (this.startPhotos.length === 0) {
      this.paintStartPhotos(() => this.openStartFilePicker());
      return;
    }
    await this.scoreStartPhotos();
  }

  private openStartFilePicker() {
    const input = document.getElementById("start-file-input");
    if (input instanceof HTMLInputElement) input.click();
  }

  private async scoreStartPhotos() {
    if (this.startBusy || this.startPhotos.length === 0) return;
    this.startBusy = true;
    this.startScoreFailed = false;
    if (this.startRetryKind !== "upload") this.startError = "";
    this.startStatus = "Scoring photos on this device with the Lite model…";
    this.paintStartPhotos();
    try {
      for (const photo of this.startPhotos) {
        if (!photo.lite) {
          photo.lite = await scoreLite(photo.tensor);
        }
      }
      // Sort descending by Lite appeal score
      this.startPhotos.sort((a, b) => (b.lite?.appeal ?? -1) - (a.lite?.appeal ?? -1));
      // Default selection to #1 if current selection is absent
      if (!this.startSelectedId || !this.startPhotos.some((p) => p.id === this.startSelectedId)) {
        this.startSelectedId = this.startPhotos[0]?.id ?? null;
      }
      this.startStatus =
        this.startPhotos.length === 1
          ? "Scored on this device. You can continue with this photo or add more to compare."
          : `Scored ${this.startPhotos.length} photos on this device. You can change your pick anytime.`;
      if (this.startRetryKind !== "upload") this.startRetryKind = null;
    } catch {
      // Plain language only: never surface technical model/runtime errors (e.g. "ERR: [wasm] TypeError…").
      this.startError = "We could not compare your photos. You can still pick one yourself.";
      this.startRetryKind = "score";
      this.startScoreFailed = true;
      if (!this.startSelectedId || !this.startPhotos.some((p) => p.id === this.startSelectedId)) {
        this.startSelectedId = this.startPhotos[0]?.id ?? null;
      }
    } finally {
      this.startBusy = false;
      this.paintStartPhotos(() => {
        if (this.startRetryKind === "upload") this.openStartFilePicker();
        else void this.scoreStartPhotos();
      });
    }
  }

  private removeStartPhoto(id: string) {
    const idx = this.startPhotos.findIndex((p) => p.id === id);
    if (idx < 0) return;
    const [removed] = this.startPhotos.splice(idx, 1);
    if (removed) {
      removed.bitmap.close();
      if (removed.revoke) URL.revokeObjectURL(removed.displayUrl);
    }
    if (this.startSelectedId === id) {
      this.startSelectedId = this.startPhotos[0]?.id ?? null;
    }
    this.paintStartPhotos();
  }

  private paintStartPhotos(onRetry?: () => void) {
    const statusEl = document.getElementById("start-status");
    if (statusEl) {
      statusEl.textContent = this.startError || this.startStatus;
      statusEl.className = this.startError ? "status warning" : "status";
    }
    const retryHost = document.getElementById("start-retry-host");
    if (retryHost) {
      const retry = onRetry ?? (this.startRetryKind === "upload" ? () => this.openStartFilePicker() : this.startRetryKind === "score" ? () => void this.scoreStartPhotos() : undefined);
      if (this.startError && retry) {
        const btn = h(
          "button",
          { type: "button", class: "button button-quiet", id: "start-retry" },
          this.startRetryKind === "upload" ? "Choose photos again" : "Try again",
        );
        btn.addEventListener("click", retry);
        retryHost.replaceChildren(btn);
      } else {
        retryHost.replaceChildren();
      }
    }
    const continueBtn = document.getElementById("start-continue") as HTMLButtonElement | null;
    if (continueBtn) {
      continueBtn.disabled = this.startPhotos.length === 0 || this.startBusy;
    }

    const gapHost = document.getElementById("start-gap-host");
    if (gapHost) {
      if (this.startPhotos.length >= 2 && this.startPhotos[0]?.lite && this.startPhotos[1]?.lite) {
        const gap = this.startPhotos[0].lite.appeal - this.startPhotos[1].lite.appeal;
        const info = photoGapLabel(gap);
        gapHost.replaceChildren(
          h(
            "p",
            { class: "gap-banner", id: "start-gap-label" },
            info.label,
            h("span", { class: "hint" }, ` (Top photo leads by ${gap.toFixed(1)} points on the Lite model.)`),
          ),
        );
      } else {
        gapHost.replaceChildren();
      }
    }

    const grid = document.getElementById("start-grid");
    if (!grid) return;
    const active = document.activeElement;
    const restoreId =
      active instanceof HTMLElement && (active.id.startsWith("start-select-") || active.id.startsWith("start-remove-") || active.id === "start-retry")
        ? active.id
        : null;
    if (this.startPhotos.length === 0) {
      grid.replaceChildren();
      if (restoreId) document.getElementById(restoreId)?.focus();
      return;
    }
    const nodes = this.startPhotos.map((photo, index) => {
      const selected = photo.id === this.startSelectedId;
      const gate = photo.lite ? gateMessage(photo.lite.petProb) : null;
      const selectBtn = h(
        "button",
        {
          type: "button",
          id: `start-select-${photo.id}`,
          class: selected ? "button" : "button button-quiet",
          "aria-pressed": selected ? "true" : "false",
          onClick: () => {
            this.startSelectedId = photo.id;
            this.paintStartPhotos();
          },
        },
        selected ? "Selected for card" : "Use this photo",
      );
      const removeBtn = h(
        "button",
        {
          type: "button",
          class: "button button-quiet",
          id: `start-remove-${photo.id}`,
          onClick: () => this.removeStartPhoto(photo.id),
        },
        "Remove",
      );
      return h(
        "figure",
        { class: selected ? "start-shot is-selected" : "start-shot", "data-photo-id": photo.id },
        h("img", { src: photo.displayUrl, alt: photo.name }),
        h(
          "figcaption",
          {},
          h("strong", {}, `Photo #${index + 1}`),
          photo.lite
            ? h("p", { class: "hint" }, `Lite appeal: ${points(photo.lite.appeal)}`)
            : h("p", { class: "hint" }, this.startScoreFailed && !this.startBusy ? "Not scored" : "Scoring…"),
          gate && gate.level !== "ok"
            ? h("p", { class: gate.level === "none" ? "warning hard" : "warning" }, gate.message)
            : null,
          h("div", { class: "actions" }, selectBtn, removeBtn),
        ),
      );
    });
    grid.replaceChildren(...nodes);
    if (restoreId) document.getElementById(restoreId)?.focus();
  }

  private async ensureWaitingPets(forceReload = false) {
    if (this.waitingPetsLoaded && !forceReload) return;
    const loaded = await loadWaitingPets();
    this.waitingPets = selectWaitingOrder(loaded.pets);
    this.waitingPetsError = loaded.error ?? "";
    this.waitingPetsLoaded = true;
    if (this.waitingPetIndex >= this.waitingPets.length) this.waitingPetIndex = 0;
  }

  private rescuePage(): HTMLElement {
    const formState = {
      name: "",
      species: 1 as 1 | 2,
      ageMonths: 36,
      breed1: 307,
      vaccinated: 1,
      dewormed: 1,
      sterilized: 1,
      fee: 0,
      dailyDollars: 3,
      description: "",
      photoUrl: "/samples/mixed-dog.jpg",
      photoTensor: null as Float32Array | null,
    };

    const nameIn = h("input", { id: "rescue-name", type: "text", maxlength: "40", required: "true", placeholder: "e.g. Maple" }) as HTMLInputElement;
    const speciesSel = h(
      "select",
      { id: "rescue-species" },
      h("option", { value: "1" }, "Dog"),
      h("option", { value: "2" }, "Cat"),
    ) as HTMLSelectElement;
    const breedSel = h("select", { id: "rescue-breed" }) as HTMLSelectElement;
    const fillBreeds = (sp: 1 | 2) => {
      breedSel.replaceChildren(
        ...breedsFor(sp).map((b) => h("option", { value: String(b.id) }, b.name)),
      );
      breedSel.value = String(defaultBreed(sp));
    };
    fillBreeds(1);
    speciesSel.addEventListener("change", () => {
      const sp = Number(speciesSel.value) === 2 ? 2 : 1;
      formState.species = sp;
      fillBreeds(sp);
    });

    const ageIn = h("input", { id: "rescue-age", type: "number", min: "0", max: "240", value: "36" }) as HTMLInputElement;
    const costIn = h("input", { id: "rescue-daily-cost", type: "number", min: "0.5", max: "50", step: "0.5", value: "0.5" }) as HTMLInputElement;
    const rescueSel = h(
      "select",
      { id: "rescue-org" },
      ...RESCUES.map((r) => h("option", { value: r.id }, r.name)),
    ) as HTMLSelectElement;
    const descIn = h("textarea", { id: "rescue-desc", rows: "3", placeholder: "Short calm note about temperament, routines, and care." }) as HTMLTextAreaElement;
    const photoIn = h("input", { id: "rescue-photo", type: "file", accept: "image/*" }) as HTMLInputElement;
    const statusEl = h("p", { id: "rescue-status", class: "status", role: "status", "aria-live": "polite" }, this.rescueStatus);
    const listHost = h("div", { id: "rescue-ranked-list" }, h("p", { class: "hint" }, "Loading ranked listings…"));

    const renderList = async (force = false) => {
      await this.ensureWaitingPets(force);
      const items = this.waitingPets.map((pet, idx) => {
        const band = waitRateInTen(pet.pWait100);
        return h(
          "li",
          { class: "rescue-item" },
          h("img", { src: pet.photoUrl, alt: pet.name }),
          h(
            "div",
            {},
            h(
              "p",
              {},
              h("strong", {}, `#${idx + 1} · ${pet.name}`),
              " · ",
              formatAgeMonths(pet.ageMonths),
              " · ",
              h("span", { class: "badge-demo" }, pet.isLocal ? "Local browser listing" : "Demo listing"),
              pet.fairnessSlot ? h("span", { class: "badge-demo" }, " 1-in-5 fairness slot") : null,
            ),
            h("p", { class: "hint" }, `${pet.rescueName} · ${band.phrase} still waiting after 100 days.`),
            h("p", { class: "hint" }, `30 days of care: ${formatMoney(pet.goalCents)} (${formatMoney(pet.dailyCostCents)}/day). Funded so far: ${formatMoney(pet.fundedCents)}.`),
          ),
        );
      });
      listHost.replaceChildren(
        h("h2", {}, `Ranked waiting list (${this.waitingPets.length})`),
        h(
          "p",
          { class: "hint" },
          "Ordered by P(wait > 100 days) from the in-browser model, with 1 slot in every 5 reserved by a human fairness rule for 0–2 month or 60+ month pets.",
        ),
        h("ol", { class: "rescue-list" }, ...items),
      );
    };

    photoIn.addEventListener("change", async () => {
      const file = photoIn.files?.[0];
      if (!file) return;
      try {
        const decoded = await decodeImage(file);
        formState.photoTensor = tensorFromBitmap(decoded.bitmap);
        formState.photoUrl = (await jpegDataUrl(decoded.bitmap)) || "/samples/mixed-dog.jpg";
        decoded.bitmap.close();
        if (decoded.revoke) URL.revokeObjectURL(decoded.displayUrl);
        statusEl.textContent = "Photo ready for on-device scoring.";
      } catch {
        statusEl.textContent = "Could not read that photo. Using a demo photo instead.";
      }
    });

    const form = h(
      "form",
      { class: "panel stack-form", id: "rescue-intake-form" },
      h("h2", {}, "Add a waiting pet (browser-local)"),
      h(
        "p",
        { class: "hint" },
        "Listings you add here stay in this browser and appear right away in your /card fundraising flow. They are not added to the public list, because client-side scores can be edited.",
      ),
      h("label", { class: "field" }, "Pet name", nameIn),
      h(
        "div",
        { class: "split" },
        h("label", { class: "field" }, "Species", speciesSel),
        h("label", { class: "field" }, "Age (months)", ageIn),
      ),
      h(
        "div",
        { class: "split" },
        h("label", { class: "field" }, "Breed", breedSel),
        h("label", { class: "field" }, "Daily care cost ($/day)", costIn),
      ),
      h("label", { class: "field" }, "Rescue", rescueSel),
      h("label", { class: "field" }, "Listing description", descIn),
      h("label", { class: "field" }, "Photo (optional)", photoIn),
      h("button", { type: "submit", class: "button", id: "rescue-submit" }, "Score and add to local list"),
      statusEl,
    );

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (this.rescueBusy) return;
      const petName = nameIn.value.trim();
      if (!petName) {
        statusEl.textContent = "Enter the pet's name.";
        return;
      }
      this.rescueBusy = true;
      statusEl.textContent = "Scoring listing on this device…";
      try {
        const sp = Number(speciesSel.value) === 2 ? 2 : 1;
        const ageMonths = Math.max(0, Math.min(240, Math.round(Number(ageIn.value) || 0)));
        const dailyCostCents = Math.max(1, Math.min(5000, Math.round((Number(costIn.value) || DEFAULT_DAILY_COST_CENTS / 100) * 100)));
        const rescueId = (rescueSel.value as RescueId) || "harbor";
        const listing: ListingInput = {
          ...blankListing(),
          name: petName,
          species: sp,
          ageMonths,
          breed1: Number(breedSel.value) || defaultBreed(sp),
          vaccinated: 1,
          dewormed: 1,
          sterilized: 1,
          description: descIn.value.trim() || `${petName} is waiting for a home.`,
        };
        const litePhoto = formState.photoTensor
          ? await scoreLite(formState.photoTensor).then((r) => ({ appeal: r.appeal, flags: r.flags, petProb: r.petProb }))
          : null;
        const outlook = await scoreAdoption(listing, litePhoto);
        const pWait100 = outlook.probs[4] ?? 0;
        const newPet: WaitingPet = {
          id: `local-${Date.now().toString(36)}`,
          name: petName,
          species: sp,
          ageMonths,
          rescueId,
          rescueName: rescueName(rescueId) ?? "Harbor Lane Rescue (demo)",
          photoUrl: formState.photoUrl || (sp === 2 ? "/samples/cat.jpg" : "/samples/mixed-dog.jpg"),
          dailyCostCents,
          goalCents: goalCentsForDaily(dailyCostCents),
          fundedCents: 0,
          pWait100,
          reasons: explainWaitingPet(listing, false),
          isDemo: false,
          isLocal: true,
        };
        saveLocalRescuePet(newPet);
        this.waitingPetsLoaded = false;
        await renderList(true);
        statusEl.textContent = `Added ${petName} to your local browser list (${waitRateInTen(pWait100).phrase} still waiting after 100 days). It is now live in /card on this device.`;
        nameIn.value = "";
        descIn.value = "";
      } catch (err) {
        statusEl.textContent = `Could not score listing: ${err instanceof Error ? err.message : "model error"}.`;
      } finally {
        this.rescueBusy = false;
      }
    });

    queueMicrotask(() => void renderList(false));

    return h(
      "section",
      { class: "stack" },
      h(
        "div",
        { class: "page-head" },
        h("h1", {}, "Rescue intake"),
        h("p", {}, "Rank waiting pets on your device and set each pet's daily care cost (30-day goal = 30 × daily cost)."),
      ),
      h(
        "div",
        { class: "actions" },
        h("a", { class: "button button-quiet", href: "/coach" }, "Open Photo Coach (retake tool)"),
        h("a", { class: "button button-quiet", href: "/card" }, "View fundraising card flow"),
      ),
      h("div", { class: "coach-grid" }, form, listHost),
    );
  }

  private noteCard(title: string, body: string): HTMLElement {
    return h("article", { class: "note-card" }, h("h2", {}, title), h("p", {}, body));
  }

  private coach(): HTMLElement {
    const form = this.listingForm();
    const results = h("div", { id: "results" });
    const section = h(
      "section",
      { class: "coach" },
      h("div", { class: "page-head" }, h("h1", {}, "Coach"), h("p", {}, "Up to five photos. The cover is the one the adoption model sees.")),
      h("div", { class: "coach-grid" }, form, results),
    );
    queueMicrotask(() => this.paintResults());
    return section;
  }

  private listingForm(): HTMLElement {
    const file = h("input", {
      id: "photo-file",
      type: "file",
      accept: "image/*,.heic,.heif",
      multiple: true,
      "aria-label": "Pet photos",
    }) as HTMLInputElement;
    file.addEventListener("change", () => {
      if (file.files) void this.addFiles(file.files);
      file.value = "";
    });
    const drop = h(
      "div",
      {
        class: "drop",
        onDragover: (event) => {
          event.preventDefault();
        },
        onDrop: (event) => {
          event.preventDefault();
          const list = (event as DragEvent).dataTransfer?.files;
          if (list) void this.addFiles(list);
        },
      },
      h("p", {}, "Drop photos here, or choose files."),
      file,
      h("div", { class: "actions" }, ...SAMPLES.map((sample) => h("button", { type: "button", class: "button button-quiet", onClick: () => void this.addSample(sample, false) }, sample.label))),
    );
    const strip = h("div", { id: "photo-strip", class: "photo-strip" });
    return h(
      "form",
      {
        class: "listing",
        id: "listing-form",
        onSubmit: (event) => {
          event.preventDefault();
          void this.score();
        },
        onInput: () => {
          this.readForm();
          this.refreshIfStale();
        },
        onChange: () => {
          this.readForm();
          this.refreshIfStale();
        },
      },
      h("h2", {}, "Photos"),
      drop,
      strip,
      h("h2", {}, "Listing"),
      this.textField("pet-name", "Name", this.listing.name),
      this.selectField("species", "Species", this.listing.species, [
        { value: 1, label: "Dog" },
        { value: 2, label: "Cat" },
      ]),
      this.numberField("age", "Age in months", this.listing.ageMonths, 0, 255, "The 2019 model uses months, not years."),
      this.breedField(),
      this.selectField("breed2", "Second breed", this.listing.breed2, [
        { value: 0, label: "None" },
        ...breedsFor(this.listing.species).map((breed) => ({ value: breed.id, label: breed.name })),
      ]),
      this.selectField("gender", "Sex", this.listing.gender, [
        { value: 1, label: "Male" },
        { value: 2, label: "Female" },
        { value: 3, label: "Mixed group" },
      ]),
      this.colorField("color1", "Color", this.listing.color1, false),
      this.colorField("color2", "Second color", this.listing.color2, true),
      this.colorField("color3", "Third color", this.listing.color3, true),
      this.selectField("size", "Size at maturity", this.listing.size, [
        { value: 1, label: "Small" },
        { value: 2, label: "Medium" },
        { value: 3, label: "Large" },
        { value: 4, label: "Extra large" },
        { value: 0, label: "Not specified" },
      ]),
      this.selectField("fur", "Fur", this.listing.fur, [
        { value: 1, label: "Short" },
        { value: 2, label: "Medium" },
        { value: 3, label: "Long" },
        { value: 0, label: "Not specified" },
      ]),
      this.yesField("vaccinated", "Vaccinated", this.listing.vaccinated),
      this.yesField("dewormed", "Dewormed", this.listing.dewormed),
      this.yesField("sterilized", "Sterilized", this.listing.sterilized),
      this.selectField("health", "Health", this.listing.health, [
        { value: 1, label: "Healthy" },
        { value: 2, label: "Minor injury" },
        { value: 3, label: "Serious injury" },
      ]),
      this.numberField("quantity", "Number of pets", this.listing.quantity, 1, 20),
      this.numberField("fee", "Fee in MYR", this.listing.fee, 0, 3000, "0 means free. The model saw 2019 Malaysian ringgit, not US dollars."),
      this.selectField(
        "state",
        "State",
        this.listing.state,
        STATES.map((state) => ({ value: state.id, label: state.name })),
        "Outside Malaysia, leave Selangor. It was the most common state in the training data, and the app says so.",
      ),
      this.numberField("video", "Videos", this.listing.videoAmt, 0, 20),
      this.numberField("photos-amt", "Photo count", this.listing.photoAmt, 0, 30, "Counts photos you have not uploaded yet. The model only sees the cover image itself."),
      h(
        "label",
        { class: "field" },
        "Description",
        h("textarea", { id: "description", rows: "5", maxlength: "2000" }, this.listing.description),
      ),
      h(
        "label",
        { class: "check" },
        h("input", {
          id: "pro-mode",
          type: "checkbox",
          checked: this.pro ? true : undefined,
          onChange: (event) => {
            this.pro = (event.target as HTMLInputElement).checked;
            this.refreshIfStale();
          },
        }),
        "Pro mode. More accurate, about 22 MB, and slower. Adoption still uses the fast model.",
      ),
      h("button", { id: "score-button", class: "button", type: "submit" }, "Score on this device"),
      h("p", { id: "coach-status", class: "status", role: "status", "aria-live": "polite" }, this.status),
    );
  }

  private textField(id: string, label: string, value: string): HTMLElement {
    const input = h("input", { id, type: "text", maxlength: "80", value }) as HTMLInputElement;
    return h("label", { class: "field" }, label, input);
  }

  private numberField(id: string, label: string, value: number, min: number, max: number, hint?: string): HTMLElement {
    const input = h("input", { id, type: "number", min: String(min), max: String(max), step: "1", value: String(value) });
    return h("label", { class: "field" }, label, input, hint ? h("span", { class: "hint" }, hint) : null);
  }

  private selectField(
    id: string,
    label: string,
    value: number,
    options: { value: number; label: string }[],
    hint?: string,
  ): HTMLElement {
    const select = h("select", { id }) as HTMLSelectElement;
    for (const option of options) {
      const node = document.createElement("option");
      node.value = String(option.value);
      node.textContent = option.label;
      if (option.value === value) node.selected = true;
      select.append(node);
    }
    if (id === "species") {
      select.addEventListener("change", () => {
        this.readForm();
        const breed = document.getElementById("breed");
        const breed2 = document.getElementById("breed2");
        if (breed instanceof HTMLSelectElement) this.fillBreedSelect(breed, this.listing.breed1, false);
        if (breed2 instanceof HTMLSelectElement) this.fillBreedSelect(breed2, this.listing.breed2, true);
      });
    }
    return h("label", { class: "field" }, label, select, hint ? h("span", { class: "hint" }, hint) : null);
  }

  private breedField(): HTMLElement {
    const select = h("select", { id: "breed" }) as HTMLSelectElement;
    this.fillBreedSelect(select, this.listing.breed1, false);
    return h("label", { class: "field" }, "Breed", select, h("span", { class: "hint" }, "If the breed is missing, use Mixed Breed for dogs or Domestic Short Hair for cats."));
  }

  private fillBreedSelect(select: HTMLSelectElement, current: number, allowNone: boolean) {
    const species = this.listing.species;
    select.replaceChildren();
    if (allowNone) {
      const none = document.createElement("option");
      none.value = "0";
      none.textContent = "None";
      select.append(none);
    }
    for (const breed of breedsFor(species)) {
      const option = document.createElement("option");
      option.value = String(breed.id);
      option.textContent = breed.name;
      select.append(option);
    }
    const allowed = new Set(breedsFor(species).map((breed) => breed.id));
    if (allowNone) allowed.add(0);
    const next = allowed.has(current) ? current : allowNone ? 0 : defaultBreed(species);
    select.value = String(next);
    if (!allowNone) this.listing.breed1 = next;
    else this.listing.breed2 = next;
  }

  private colorField(id: string, label: string, value: number, allowNone: boolean): HTMLElement {
    const options = [
      ...(allowNone ? [{ value: 0, label: "None" }] : []),
      ...COLORS.map((color) => ({ value: color.id, label: color.name })),
    ];
    return this.selectField(id, label, value, options);
  }

  private yesField(id: string, label: string, value: number): HTMLElement {
    return this.selectField(id, label, value, [
      { value: 1, label: "Yes" },
      { value: 2, label: "No" },
      { value: 3, label: "Not sure" },
    ]);
  }

  private readForm() {
    const value = (id: string) => document.getElementById(id);
    const num = (id: string, fallback: number) => {
      const node = value(id);
      if (!(node instanceof HTMLInputElement || node instanceof HTMLSelectElement)) return fallback;
      const parsed = Number(node.value);
      return Number.isFinite(parsed) ? parsed : fallback;
    };
    const text = (id: string) => {
      const node = value(id);
      if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) return node.value;
      return "";
    };
    const species = num("species", this.listing.species) === 2 ? 2 : 1;
    this.listing = {
      name: text("pet-name"),
      species,
      ageMonths: num("age", 0),
      breed1: num("breed", defaultBreed(species)),
      breed2: num("breed2", 0),
      gender: num("gender", 1),
      color1: num("color1", 1),
      color2: num("color2", 0),
      color3: num("color3", 0),
      size: num("size", 2),
      fur: num("fur", 1),
      vaccinated: num("vaccinated", 3),
      dewormed: num("dewormed", 3),
      sterilized: num("sterilized", 3),
      health: num("health", 1),
      quantity: Math.max(1, num("quantity", 1)),
      fee: Math.max(0, num("fee", 0)),
      state: num("state", DEFAULT_STATE),
      videoAmt: Math.max(0, num("video", 0)),
      photoAmt: Math.max(0, num("photos-amt", this.photos.length)),
      description: text("description"),
    };
    const pro = value("pro-mode");
    if (pro instanceof HTMLInputElement) this.pro = pro.checked;
    try {
      sessionStorage.setItem("furframe-listing", JSON.stringify(this.listing));
    } catch {
      /* ignore quota */
    }
  }

  private setStatus(text: string) {
    this.status = text;
    const node = document.getElementById("coach-status");
    if (node) node.textContent = text;
  }

  /** Identity of what a score describes: every photo in order, the cover, the listing, and the mode. */
  private stateKey(): string {
    return JSON.stringify({
      photos: this.photos.map((photo) => photo.id),
      cover: this.photos[this.cover]?.id ?? null,
      listing: this.listing,
      pro: this.pro,
    });
  }

  /** The last result, only while it still describes the current cover photo, photos, listing, and mode. */
  private freshResult(): Result | null {
    if (!this.result || this.scoredKey === null) return null;
    return this.scoredKey === this.stateKey() ? this.result : null;
  }

  private isStale(): boolean {
    return this.result !== null && this.freshResult() === null;
  }

  private photoKey(): string {
    return JSON.stringify({ photos: this.photos.map((photo) => photo.id), cover: this.photos[this.cover]?.id ?? null });
  }

  private staleReason(): string {
    const photosChanged = this.scoredPhotos !== null && this.scoredPhotos !== this.photoKey();
    if (!photosChanged && this.result && this.scoredListing !== null && this.scoredListing !== JSON.stringify(this.listing)) {
      return "The listing changed after the last score. The earlier score is no longer attached. Score again on this device to see the new result.";
    }
    return STALE_MESSAGE;
  }

  /** After photos or the listing change, repaint the results so an outdated score is not shown as current. */
  private refreshIfStale() {
    if (!this.isStale()) return;
    if (location.pathname === "/coach") this.paintResults();
  }

  private setSampleError(text: string) {
    this.sampleError = text;
    const node = document.getElementById("app-status");
    if (node) {
      node.textContent = text;
      node.className = text ? "status warning" : "status";
    }
    if (text) this.setStatus(text);
  }

  private paintPhotos() {
    const strip = document.getElementById("photo-strip");
    if (!strip) return;
    strip.replaceChildren(
      ...this.photos.map((photo, index) =>
        h(
          "figure",
          { class: index === this.cover ? "shot is-cover" : "shot" },
          h("img", { src: photo.displayUrl, alt: photo.name || `Photo ${index + 1}` }),
          h("figcaption", {}, index === this.cover ? "Cover" : `Photo ${index + 1}`, ` · ${photo.width}×${photo.height}`),
          h(
            "div",
            { class: "shot-actions" },
            index === this.cover
              ? null
              : h("button", { type: "button", onClick: () => this.makeCover(index) }, "Make cover"),
            h("button", { type: "button", onClick: () => this.removePhoto(index) }, "Remove"),
          ),
        ),
      ),
    );
  }

  private async addFiles(files: FileList) {
    for (const file of files) {
      if (this.photos.length >= 5) {
        this.setStatus("Five photos is the maximum. Remove one to add another.");
        break;
      }
      try {
        await this.addDecoded(file, file.name);
      } catch {
        this.setStatus(`${file.name} could not be read. Export a JPEG or PNG and try again.`);
      }
    }
    this.syncPhotoCount();
    this.paintPhotos();
    this.refreshIfStale();
  }

  /** Download and decode a sample without touching app state, so a failure changes nothing. */
  private async decodeSample(sample: Sample): Promise<{ decoded: Decoded; tensor: Float32Array }> {
    const decoded = await decodeImage(sample.file);
    try {
      return { decoded, tensor: tensorFromBitmap(decoded.bitmap) };
    } catch (error) {
      decoded.bitmap.close();
      if (decoded.revoke) URL.revokeObjectURL(decoded.displayUrl);
      throw error;
    }
  }

  private sampleFailure(sample: Sample, error: unknown): string {
    const detail = error instanceof Error && error.message ? ` (${error.message})` : "";
    return `Could not load the sample “${sample.label}”${detail}. Nothing was changed. Check the connection, then press the sample button again to retry, or choose your own photo.`;
  }

  private placeSample(sample: Sample, loaded: { decoded: Decoded; tensor: Float32Array }, replace: boolean) {
    if (replace) this.clearPhotos();
    const { decoded, tensor } = loaded;
    this.photos.push({
      id: crypto.randomUUID(),
      name: sample.label,
      width: decoded.width,
      height: decoded.height,
      displayUrl: decoded.displayUrl,
      revoke: decoded.revoke,
      bitmap: decoded.bitmap,
      tensor,
    });
    if (replace || this.photos.length === 1) {
      this.listing = { ...sample.listing };
      this.cover = this.photos.length - 1;
      try {
        sessionStorage.setItem("furframe-listing", JSON.stringify(this.listing));
      } catch {
        /* ignore */
      }
    }
    this.syncPhotoCount();
  }

  /** Add a sample on the coach page. Resolves true when the photo was added. */
  async addSample(sample: Sample, replace: boolean): Promise<boolean> {
    if (!replace && this.photos.length >= 5) {
      this.setStatus("Five photos is the maximum. Remove one to add another.");
      return false;
    }
    let loaded: { decoded: Decoded; tensor: Float32Array };
    try {
      loaded = await this.decodeSample(sample);
    } catch (error) {
      // Photos, listing, result, and URL stay exactly as they were.
      this.setSampleError(this.sampleFailure(sample, error));
      return false;
    }
    this.setSampleError("");
    const active = document.activeElement;
    const hadFocus = active instanceof HTMLElement && active !== document.body;
    this.placeSample(sample, loaded, replace);
    if (location.pathname === "/coach") {
      this.render("/coach");
      if (hadFocus && (document.activeElement === document.body || document.activeElement === null)) this.focusCoachHeading();
    } else {
      this.refreshIfStale();
    }
    return true;
  }

  private async addDecoded(source: Blob, name: string) {
    const decoded = await decodeImage(source);
    this.photos.push({
      id: crypto.randomUUID(),
      name,
      width: decoded.width,
      height: decoded.height,
      displayUrl: decoded.displayUrl,
      revoke: decoded.revoke,
      bitmap: decoded.bitmap,
      tensor: tensorFromBitmap(decoded.bitmap),
    });
    if (this.photos.length === 1) this.cover = 0;
  }

  private syncPhotoCount() {
    if (this.photos.length > this.listing.photoAmt) this.listing.photoAmt = this.photos.length;
    const input = document.getElementById("photos-amt");
    if (input instanceof HTMLInputElement && this.photos.length > Number(input.value || 0)) {
      input.value = String(this.photos.length);
    }
  }

  private clearPhotos() {
    for (const photo of this.photos) {
      photo.bitmap.close();
      if (photo.revoke) URL.revokeObjectURL(photo.displayUrl);
    }
    this.photos = [];
    this.cover = 0;
  }

  private makeCover(index: number) {
    const [photo] = this.photos.splice(index, 1);
    if (!photo) return;
    this.photos.unshift(photo);
    this.cover = 0;
    this.paintPhotos();
    this.refreshIfStale();
  }

  private removePhoto(index: number) {
    const [photo] = this.photos.splice(index, 1);
    if (photo) {
      photo.bitmap.close();
      if (photo.revoke) URL.revokeObjectURL(photo.displayUrl);
    }
    if (this.cover >= this.photos.length) this.cover = 0;
    this.paintPhotos();
    this.refreshIfStale();
  }

  private focusCoachHeading() {
    const heading = this.root.querySelector("h1");
    if (heading instanceof HTMLElement) {
      heading.tabIndex = -1;
      heading.focus();
    }
  }

  /** Open a sample from Judges, Home, or the results panel, score it, and land on the Coach heading. */
  async openSample(id: string) {
    const sample = SAMPLES.find((item) => item.id === id);
    if (!sample) return;
    let loaded: { decoded: Decoded; tensor: Float32Array };
    try {
      // Load first. The URL only changes once the photo is ready.
      loaded = await this.decodeSample(sample);
    } catch (error) {
      this.setSampleError(this.sampleFailure(sample, error));
      const status = document.getElementById("app-status");
      if (status instanceof HTMLElement && (document.activeElement === document.body || document.activeElement === null)) status.focus();
      return;
    }
    this.setSampleError("");
    this.flowMode = "coach";
    if (location.pathname !== "/coach") history.pushState({}, "", "/coach");
    this.placeSample(sample, loaded, true);
    this.render("/coach", true);
    await this.score();
    // Scoring repaints the results only. Keep keyboard focus on the Coach heading if it fell back to the page.
    if (location.pathname === "/coach" && (document.activeElement === document.body || document.activeElement === null)) {
      this.focusCoachHeading();
    }
  }

  async score() {
    if (this.busy) return;
    if (document.getElementById("listing-form")) this.readForm();
    this.busy = true;
    const button = document.getElementById("score-button");
    if (button instanceof HTMLButtonElement) button.disabled = true;
    if (this.result) this.previous = this.result;

    // Snapshot state BEFORE the first await so mid-flight cover or listing edits cannot attach old scores to new state (P1 async).
    const gen = ++this.scoreGen;
    const snapKey = this.stateKey();
    const snapListingJson = JSON.stringify(this.listing);
    const snapPhotosKey = this.photoKey();
    const snapListing: ListingInput = { ...this.listing };
    const snapPhotos = this.photos.slice();
    const snapCoverIndex = this.cover;
    const snapCover = snapPhotos[snapCoverIndex] ?? null;
    const snapPro = this.pro;

    try {
      const prep = await loadPrep();
      const photoScores: PhotoScore[] = [];
      if (snapPhotos.length) {
        this.setStatus("Loading the fast photo model, about 5.6 MB, if it is not cached.");
        for (let i = 0; i < snapPhotos.length; i++) {
          this.setStatus(`Scoring photo ${i + 1} of ${snapPhotos.length}…`);
          photoScores.push({ id: snapPhotos[i]!.id, lite: await scoreLite(snapPhotos[i]!.tensor) });
        }
      }
      const coverScore = photoScores[snapCoverIndex] ?? null;
      const litePhoto = coverScore
        ? { appeal: coverScore.lite.appeal, flags: coverScore.lite.flags, petProb: coverScore.lite.petProb }
        : null;
      this.setStatus("Scoring adoption…");
      const outlook = await scoreAdoption(snapListing, litePhoto);
      const litePhotos = photoScores.map((score) => ({
        appeal: score.lite.appeal,
        flags: score.lite.flags,
        petProb: score.lite.petProb,
      }));
      const whatIfs = await runWhatIfs(snapListing, litePhoto, litePhotos, snapCoverIndex, outlook.p30);
      if (snapPro && snapPhotos.length) {
        this.setStatus("Loading the precise model, about 22 MB…");
        for (let i = 0; i < snapPhotos.length; i++) {
          this.setStatus(`Precise model, photo ${i + 1} of ${snapPhotos.length}…`);
          photoScores[i]!.pro = await scorePro(snapPhotos[i]!.tensor);
        }
      }
      const shown = snapPro && coverScore?.pro ? coverScore.pro : coverScore?.lite ?? null;
      const notes = [
        ...(snapCover ? photoGeometryNotes(snapCover.width, snapCover.height) : ["No photo. Image features are missing, which the adoption model accepts."]),
        ...(shown ? flagNotes(prep.image_models.flag_order, shown.flags) : []),
      ];
      const latin = nonLatinNote(snapListing.description);
      if (latin) notes.push(latin);
      if (descWords(snapListing.description) < 8) {
        notes.push("The description is very short. The adoption model uses the wording. Write a few honest sentences and rescore.");
      }
      if (snapListing.state === DEFAULT_STATE) {
        notes.push("State is Selangor, the default. That matches the most common 2019 state. It is the right stand-in when the pet is not in Malaysia.");
      }
      const liteMs = photoScores.reduce((sum, score) => sum + score.lite.ms, 0);
      const proMs = photoScores.reduce((sum, score) => sum + (score.pro?.ms ?? 0), 0);
      const computed: Result = {
        photos: photoScores,
        coverId: snapCover?.id ?? null,
        outlook,
        appeal: shown?.appeal ?? null,
        percentile: shown?.percentile ?? null,
        flags: shown?.flags ?? null,
        flagOrder: prep.image_models.flag_order,
        petProb: coverScore ? coverScore.lite.petProb : null,
        tips: shown ? flagTips(prep.image_models.flag_order, shown.flags) : [],
        notes,
        whatIfs,
        timings: [
          photoScores.length ? `Fast model ${Math.round(liteMs)} ms for ${photoScores.length} photo${photoScores.length === 1 ? "" : "s"}` : "",
          proMs ? `Precise model ${Math.round(proMs)} ms` : "",
          `Adoption model ${outlook.ms.toFixed(1)} ms`,
        ]
          .filter(Boolean)
          .join(" · "),
        pro: snapPro,
      };

      // Never tag an older snapshot's result with the post-await stateKey().
      this.result = computed;
      this.scoredKey = snapKey;
      this.scoredListing = snapListingJson;
      this.scoredPhotos = snapPhotosKey;

      if (this.scoreGen !== gen || this.stateKey() !== snapKey) {
        this.setStatus(this.staleReason());
      } else {
        this.setStatus("Scored on this device. The photo was not uploaded.");
      }
      this.paintResults();
    } catch (error) {
      const message = error instanceof Error && error.message ? error.message : "Scoring failed.";
      this.setStatus(`${message} Press “Score on this device” to try again.`);
      this.paintResults();
    } finally {
      this.busy = false;
      if (button instanceof HTMLButtonElement) button.disabled = false;
    }
  }

  private paintResults() {
    const host = document.getElementById("results");
    if (!host) return;
    const result = this.freshResult();
    if (!result) {
      if (this.isStale()) {
        host.replaceChildren(
          h(
            "div",
            { class: "panel empty", id: "stale-results" },
            h("h2", {}, "Results"),
            h("p", { class: "warning", role: "status" }, this.staleReason()),
            h("p", {}, "Press “Score on this device” to score the current cover photo and listing."),
          ),
        );
        return;
      }
      host.replaceChildren(h("div", { class: "panel empty" }, h("h2", {}, "Results"), h("p", {}, this.status)));
      return;
    }
    const gate = result.petProb === null ? null : gateMessage(result.petProb);
    const previous = this.previous;
    const delta =
      previous && result.appeal !== null && previous.appeal !== null
        ? h(
            "p",
            { class: "delta", id: "retake-delta" },
            `Appeal ${points(previous.appeal)} → ${points(result.appeal)} (${signed(result.appeal - previous.appeal)} on the 0–100 score). 30-day chance ${pct(previous.outlook.p30)} → ${pct(result.outlook.p30)} (${signed((result.outlook.p30 - previous.outlook.p30) * 100, 1)} percentage points).`,
          )
        : null;
    host.replaceChildren(
      h(
        "div",
        { class: "panel" },
        h("h2", {}, "Appeal"),
        gate && gate.level !== "ok"
          ? h("p", { id: "pet-warning", class: gate.level === "none" ? "warning hard" : "warning", role: "status" }, gate.message)
          : null,
        result.appeal === null
          ? h("p", {}, "No photo score.")
          : h(
              "div",
              { class: "score-row" },
              h("p", { class: "score", id: "appeal-value" }, points(result.appeal)),
              h(
                "p",
                {},
                result.percentile === null
                  ? ""
                  : `About the ${ordinal(Math.round(result.percentile))} percentile of this model's scores on its training photos.`,
                result.pro ? " Precise model." : " Fast model.",
              ),
            ),
        h("p", { id: "device-timings", class: "hint" }, result.timings),
        h(
          "div",
          { class: "photo-scores" },
          ...result.photos.map((score, index) => {
            const shown = result.pro && score.pro ? score.pro : score.lite;
            return h(
              "p",
              {},
              `${index === this.cover ? "Cover" : `Photo ${index + 1}`}: ${points(shown.appeal)} appeal · ${Math.round(shown.ms)} ms`,
              score.lite ? ` · pet check ${(score.lite.petProb).toFixed(2)}` : "",
            );
          }),
        ),
        delta,
        h(
          "div",
          { class: "actions" },
          h("a", { class: "button", href: "/card" }, "Make the adoption card"),
          h(
            "button",
            {
              type: "button",
              class: "button button-quiet",
              onClick: () => void this.openSample("spaniel").then(() => undefined),
            },
            "Score the spaniel and compare",
          ),
        ),
      ),
      h(
        "div",
        { class: "panel" },
        h("h2", {}, "What to reshoot"),
        result.tips.length
          ? h(
              "ol",
              { class: "tips" },
              ...result.tips.map((tip) => h("li", {}, h("strong", {}, tip.title), " ", tip.body)),
            )
          : h("p", {}, "No composition flag is asking for a retake. Another photo can still score differently. Rescore it and compare."),
        h(
          "p",
          { class: "hint" },
          "These flags barely predict the appeal score on their own. The app does not add points for them. Retake, rescore, and read the new number.",
        ),
        result.notes.length ? h("ul", { class: "notes" }, ...result.notes.map((note) => h("li", {}, note))) : null,
        result.flags
          ? h(
              "ul",
              { class: "flags" },
              ...result.flagOrder.map((name, index) => {
                const probability = result.flags?.[index] ?? 0;
                return h(
                  "li",
                  {},
                  h("span", {}, name),
                  h("span", {}, flagWord(probability), " · ", `${Math.round(probability * 100)}%`),
                );
              }),
            )
          : null,
      ),
      this.outlookPanel(result.outlook, result.whatIfs),
    );
  }

  private outlookPanel(outlook: Outlook, whatIfs: WhatIfRow[]): HTMLElement {
    return h(
      "div",
      { class: "panel" },
      h("h2", {}, "Adoption outlook"),
      h("p", { class: "score", id: "adoption-p30" }, pct(outlook.p30)),
      h("p", {}, "Calibrated chance of adoption within 30 days. ", h("strong", {}, outlook.bandLabel), "."),
      h(
        "p",
        { class: "hint" },
        "Trained on 2019 Malaysian listings. A probability, not a promise. Raw model chance before calibration: ",
        pct(outlook.p30raw),
        ".",
      ),
      h(
        "ul",
        { class: "bars" },
        ...outlook.probs.map((probability, index) =>
          h(
            "li",
            {},
            h("span", {}, CLASS_LABELS[index] ?? ""),
            h("span", { class: "bar", style: `--w:${Math.round(probability * 100)}%` }, h("span", {})),
            h("span", {}, pct(probability)),
          ),
        ),
      ),
      h("h3", {}, "What-if, from the same model"),
      whatIfs.length
        ? h(
            "ul",
            { class: "whatif" },
            ...whatIfs.map((row) =>
              h(
                "li",
                {},
                h("strong", {}, row.title),
                ` moves the 30-day chance to ${pct(row.p30)} (${signed(row.delta * 100, 1)} percentage points). `,
                row.detail,
              ),
            ),
          )
        : h("p", {}, "No single edit in the form raised the 30-day chance by half a point or more. A new photo can still change it. Rescore to see."),
      h("p", { class: "hint" }, "What-if numbers are the model run again with one field changed. They do not edit your form, and they are not causal proof."),
    );
  }

  private cardPage(): HTMLElement {
    this.lastGiftReceipt = null;
    const preview = h("div", { id: "card-preview", class: "preview" });
    const right = h("div", { id: "waiting-pet-column", class: "stack" }, h("div", { id: "waiting-pet-panel" }), h("div", { id: "card-form" }));
    const page = h(
      "section",
      { class: "stack" },
      h("h1", {}, "Your pet's card"),
      h("p", {}, "Download your card for free, or meet a waiting rescue pet and send a simulated care gift."),
      h("p", { id: "card-updating", class: "status", role: "status", "aria-live": "polite", hidden: "true" }, ""),
      h("div", { class: "card-split" }, preview, right),
    );
    queueMicrotask(() => this.requestCardRedraw(preview));
    return page;
  }

  private selectedStartPhoto(): StartPhoto | null {
    if (!this.startPhotos.length) return null;
    return this.startPhotos.find((p) => p.id === this.startSelectedId) ?? this.startPhotos[0] ?? null;
  }

  /**
   * Single draw scheduler for the card page. Clicks and gift completion only update state and call
   * requestCardRedraw. At most one paint runs at a time; requests that arrive while a paint is in
   * flight are coalesced into one more paint afterwards. Every paint reads the current state, so the
   * final canvas, text/ARIA, download link, switcher, panel, and form match the latest state.
   */
  private requestCardRedraw(preview: HTMLElement, restore?: { focusId?: string; announcePet?: boolean }) {
    this.cardPreview = preview;
    if (restore) {
      this.cardRestore = {
        focusId: restore.focusId ?? this.cardRestore?.focusId,
        announcePet: Boolean(restore.announcePet || this.cardRestore?.announcePet),
      };
    }
    if (this.cardDrawing) {
      this.cardRedrawQueued = true;
      return;
    }
    void this.drainCardDraws();
  }

  private async drainCardDraws() {
    this.cardDrawing = true;
    this.beginCardBusy();
    try {
      do {
        this.cardRedrawQueued = false;
        const preview = this.cardPreview;
        const restore = this.cardRestore;
        this.cardRestore = undefined;
        if (!preview) break;
        try {
          await this.paintCard(preview, restore);
        } catch (error) {
          console.error(error);
          this.cardBusyError = "Could not update your card. You can try again.";
        }
      } while (this.cardRedrawQueued);
    } finally {
      this.cardDrawing = false;
      this.endCardBusy();
    }
  }

  private cardBusyApi() {
    return {
      begin: () => this.beginCardBusy(),
      end: () => this.endCardBusy(),
      locked: () => this.cardIsLocked(),
    };
  }

  private cardIsLocked(): boolean {
    return this.cardBusyCount > 0 && !this.cardBusyTimedOut;
  }

  private beginCardBusy() {
    this.cardBusyCount += 1;
    if (this.cardBusyCount === 1) {
      this.cardBusyTimedOut = false;
      if (!this.cardBusyError.startsWith("Could not")) this.cardBusyError = "";
      this.armCardBusyTimeout();
    }
    this.applyCardLock();
  }

  private endCardBusy() {
    this.cardBusyCount = Math.max(0, this.cardBusyCount - 1);
    if (this.cardBusyCount === 0) {
      this.clearCardBusyTimeout();
      this.cardBusyTimedOut = false;
      if (!this.cardBusyError.startsWith("Could not")) this.cardBusyError = "";
    }
    this.applyCardLock();
  }

  private armCardBusyTimeout() {
    this.clearCardBusyTimeout();
    this.cardBusyTimer = setTimeout(() => {
      if (this.cardBusyCount <= 0) return;
      this.cardBusyTimedOut = true;
      this.cardBusyError = "Updating your card took too long. You can try again.";
      this.applyCardLock();
    }, 10000);
  }

  private clearCardBusyTimeout() {
    if (this.cardBusyTimer) {
      clearTimeout(this.cardBusyTimer);
      this.cardBusyTimer = null;
    }
  }

  private applyCardLock() {
    const locked = this.cardIsLocked();
    const updating = document.getElementById("card-updating");
    if (updating) {
      if (this.cardBusyError) {
        updating.hidden = false;
        updating.removeAttribute("hidden");
        updating.textContent = this.cardBusyError;
        updating.className = "status warning";
      } else if (this.cardBusyCount > 0) {
        updating.hidden = false;
        updating.removeAttribute("hidden");
        updating.textContent = "Updating your card…";
        updating.className = "status";
      } else {
        updating.hidden = true;
        updating.setAttribute("hidden", "true");
        updating.textContent = "";
        updating.className = "status";
      }
    }
    const setDisabled = (el: Element | null, disabled: boolean) => {
      if (el instanceof HTMLButtonElement) el.disabled = disabled;
    };
    setDisabled(document.getElementById("fund-submit"), locked);
    setDisabled(document.getElementById("fund-skip"), locked);
    setDisabled(document.getElementById("publish-free-card"), locked);
    setDisabled(document.getElementById("next-waiting-pet"), locked);
    for (const btn of Array.from(document.querySelectorAll("#card-photo-switcher button"))) setDisabled(btn, locked);
    const download = document.getElementById("card-download");
    if (download instanceof HTMLAnchorElement) {
      if (locked) {
        if (download.getAttribute("href")) download.dataset.href = download.getAttribute("href") || "";
        download.removeAttribute("href");
        download.setAttribute("aria-disabled", "true");
        download.setAttribute("tabindex", "-1");
      } else {
        if (download.dataset.href) download.setAttribute("href", download.dataset.href);
        download.removeAttribute("aria-disabled");
        download.removeAttribute("tabindex");
      }
    }
    const changePhoto = [...document.querySelectorAll("#card-preview a")].find((a) => (a.textContent || "").trim() === "Change photo");
    if (changePhoto instanceof HTMLAnchorElement) {
      if (locked) {
        changePhoto.setAttribute("aria-disabled", "true");
        changePhoto.setAttribute("tabindex", "-1");
      } else {
        changePhoto.removeAttribute("aria-disabled");
        changePhoto.removeAttribute("tabindex");
      }
    }
  }

  private currentCardPhoto(): { useStart: boolean; photo: Photo | null } {
    const useStart = this.flowMode === "fundraising" && this.startPhotos.length > 0;
    const photo = useStart ? this.selectedStartPhoto() : (this.photos[this.cover] ?? null);
    return { useStart, photo };
  }

  private currentWaitingPet(): WaitingPet | null {
    return this.waitingPets[this.waitingPetIndex] ?? null;
  }

  private cardStateKey(): string {
    const { photo } = this.currentCardPhoto();
    const pet = this.currentWaitingPet();
    return JSON.stringify([
      photo?.id ?? null,
      pet?.id ?? null,
      pet?.fundedCents ?? null,
      pet ? this.fundedWaitingPetIds.has(pet.id) : false,
      this.startPetName,
      this.waitingPets.map((p) => p.id).join(","),
      this.waitingPetsError,
    ]);
  }

  private cardPreviewAlive(preview: HTMLElement, gen: number): boolean {
    return gen === this.cardPageGen && preview.isConnected && document.getElementById("card-preview") === preview;
  }

  private syncPhotoSwitcher(preview: HTMLElement) {
    const selected = this.selectedStartPhoto()?.id ?? null;
    for (const btn of Array.from(preview.querySelectorAll("#card-photo-switcher button"))) {
      const on = btn.getAttribute("data-photo-id") === selected;
      btn.setAttribute("aria-pressed", on ? "true" : "false");
      btn.className = on ? "button" : "button button-quiet";
    }
  }

  /** Photo and waiting pet selected at the moment of the call, for publish and checkout. */
  private currentCardPublishFields(): {
    petName: string;
    story: (withGift: boolean, pet: WaitingPet | null) => string;
    appeal: number | null;
    p30: number | null;
    waitBand: string;
    bitmap: ImageBitmap | null;
    waitingPet: WaitingPet | null;
  } {
    const { useStart, photo } = this.currentCardPhoto();
    const pet = this.currentWaitingPet();
    if (useStart) {
      const petName = this.startPetName.trim() || "My pet";
      const lite = (photo as StartPhoto | null)?.lite ?? null;
      return {
        petName,
        story: (withGift, storyPet) =>
          storyPet
            ? withGift
              ? `${petName} is helping feed ${storyPet.name}.`
              : `${petName} met ${storyPet.name}, who is still waiting.`
            : "Portrait card created on this device.",
        appeal: lite?.appeal ?? null,
        p30: null,
        waitBand: pet ? waitRateInTen(pet.pWait100).phrase : "",
        bitmap: photo?.bitmap ?? null,
        waitingPet: pet,
      };
    }
    const result = this.freshResult();
    const stale = this.isStale();
    const coachStory = stale ? STALE_CARD_STORY : (this.listing.description || "Looking for a home.").slice(0, 280);
    return {
      petName: this.listing.name || "A pet",
      story: () => coachStory,
      appeal: result?.appeal ?? null,
      p30: result?.outlook.p30 ?? null,
      waitBand: stale ? "" : result?.outlook.bandLabel ?? "",
      bitmap: photo?.bitmap ?? null,
      waitingPet: pet,
    };
  }

  /** Show the stored donation receipt only on the screen of the pet that received the gift. */
  private restoreGiftReceipt(formHost: HTMLElement) {
    const status = formHost.querySelector("#fund-status");
    if (!(status instanceof HTMLElement)) return;
    const pet = this.currentWaitingPet();
    const receipt = this.lastGiftReceipt;
    if (receipt && pet && receipt.waitingPetId === pet.id) {
      status.replaceChildren();
      status.textContent = receipt.text;
      status.setAttribute("data-receipt-pet-id", receipt.waitingPetId);
      if (receipt.cardPath) status.append(" ", h("a", { href: receipt.cardPath, id: "fund-share-link" }, "Open shared card"));
      return;
    }
    if (status.getAttribute("data-receipt-pet-id")) {
      status.textContent = "";
      status.removeAttribute("data-receipt-pet-id");
    }
  }

  /** Update pet name, amount, button, form labels, and card sentence in the same click as the selection change. */
  private commitVisiblePetChrome() {
    const pet = this.currentWaitingPet();
    if (!pet) return;
    const name = document.getElementById("waiting-pet-name");
    if (name) name.textContent = pet.name;
    const card = document.getElementById("waiting-pet-card");
    if (card) card.setAttribute("data-waiting-pet-id", pet.id);
    const meta = document.getElementById("waiting-pet-meta");
    if (meta) meta.textContent = `${formatAgeMonths(pet.ageMonths)} · ${pet.rescueName}`;
    const photo = document.querySelector(".waiting-photo");
    if (photo instanceof HTMLImageElement) {
      photo.src = pet.photoUrl;
      photo.alt = `${pet.name}, ${pet.species === 2 ? "cat" : "dog"}`;
    }
    const rate = document.getElementById("waiting-pet-rate");
    if (rate) rate.textContent = waitRateSentence(pet.pWait100, Boolean(pet.fairnessSlot));
    const goal = document.getElementById("waiting-pet-goal");
    if (goal) {
      goal.replaceChildren(h("strong", {}, `30 days of care: ${formatMoney(pet.goalCents)}. Funded so far: ${formatMoney(pet.fundedCents)}.`));
    }
    const progress = document.getElementById("waiting-progress");
    if (progress) {
      progress.setAttribute("aria-label", `30-day care funding for ${pet.name}`);
      progress.setAttribute("aria-valuenow", String(pet.fundedCents));
      progress.setAttribute("aria-valuemax", String(pet.goalCents));
    }
    const legend = document.querySelector("#fundraising-form legend");
    if (legend) legend.textContent = `Support ${pet.name}'s 30-day care (simulated)`;
    const submit = document.getElementById("fund-submit");
    if (submit) submit.textContent = `Help feed ${pet.name} (demo)`;
    const owner = this.startPetName.trim() || "My pet";
    const line = document.getElementById("card-summary-line");
    if (line) {
      line.textContent = this.fundedWaitingPetIds.has(pet.id)
        ? `${owner} is helping feed ${pet.name}.`
        : `${owner} met ${pet.name}, who is still waiting.`;
    }
    const formHost = document.getElementById("card-form");
    if (formHost) this.restoreGiftReceipt(formHost);
  }

  private async paintCard(preview: HTMLElement, restore?: { focusId?: string; announcePet?: boolean }) {
    const gen = this.cardPageGen;
    const initial = this.currentCardPhoto();
    const useStart = initial.useStart;
    const photo = initial.photo;

    if (!photo) {
      preview.replaceChildren(
        h("p", {}, "Add a photo first to make your pet's card."),
        h(
          "div",
          { class: "actions" },
          h("a", { class: "button", href: "/start" }, "Add my pet's photos"),
          h("a", { class: "button button-quiet", href: "/coach" }, "Go to the coach"),
        ),
      );
      return;
    }

    await this.ensureWaitingPets(false);
    if (!this.cardPreviewAlive(preview, gen)) return;
    // Read the selection after the await: a click while loading already changed it.
    const latest = this.currentCardPhoto();
    const drawnPhoto = latest.photo ?? photo;
    const startPhoto = latest.useStart ? (drawnPhoto as StartPhoto) : null;
    const stateKey = this.cardStateKey();
    const activePet = this.currentWaitingPet();

    let text: AdoptionCardText;
    let gateLevel: "ok" | "soft" | "none" = "ok";
    let storyForPublish: (withGift?: boolean) => string;
    let appealForPublish: number | null;
    let p30ForPublish: number | null;
    let waitBandForPublish: string;
    let ownerLine: string | null = null;

    if (useStart && startPhoto) {
      const petName = this.startPetName.trim() || "My pet";
      const lite = startPhoto.lite ?? null;
      const gate = lite ? gateMessage(lite.petProb) : null;
      gateLevel = gate?.level ?? "ok";
      const warning = gate && gate.level !== "ok" ? gate.message : null;
      storyForPublish = (withGift?: boolean) =>
        activePet
          ? withGift
            ? `${petName} is helping feed ${activePet.name}.`
            : `${petName} met ${activePet.name}, who is still waiting.`
          : "Portrait card created on this device.";
      appealForPublish = lite?.appeal ?? null;
      p30ForPublish = null;
      waitBandForPublish = activePet ? waitRateInTen(activePet.pWait100).phrase : "";
      // The owner's own pet is not waiting for adoption: one plain sentence about the waiting pet instead.
      ownerLine = activePet
        ? this.fundedWaitingPetIds.has(activePet.id)
          ? `${petName} is helping feed ${activePet.name}.`
          : `${petName} met ${activePet.name}, who is still waiting.`
        : "Portrait card created on this device.";
      text = {
        name: petName,
        story: ownerLine,
        appeal: null,
        p30: null,
        wait: "",
        notice: null,
        warning,
        ownerLine,
      };
    } else {
      // Coach flow: only a result computed for this exact cover photo, photos, and listing may appear on the card.
      const result = this.freshResult();
      const stale = this.isStale();
      const coachStory = stale ? STALE_CARD_STORY : (this.listing.description || "Looking for a home.").slice(0, 280);
      storyForPublish = () => coachStory;
      const gate = result && result.petProb !== null ? gateMessage(result.petProb) : null;
      gateLevel = gate?.level ?? "ok";
      const warning = gate && gate.level !== "ok" ? gate.message : null;
      const notice = stale ? this.staleReason() : null;
      appealForPublish = result?.appeal ?? null;
      p30ForPublish = result?.outlook.p30 ?? null;
      waitBandForPublish = stale ? "" : result?.outlook.bandLabel ?? "";
      text = {
        name: this.listing.name || "A pet",
        story: storyForPublish(false),
        appeal: appealForPublish,
        p30: p30ForPublish,
        wait: stale ? "Score again to see a wait band" : result?.outlook.bandLabel ?? "",
        notice,
        warning,
      };
    }

    const card = await drawAdoptionCard({ ...text, bitmap: drawnPhoto.bitmap });
    if (!this.cardPreviewAlive(preview, gen)) return;
    if (this.cardStateKey() !== stateKey) {
      // The selection or funding changed while drawing. Do not commit a stale snapshot; paint again.
      this.cardRedrawQueued = true;
      return;
    }
    card.id = "card-canvas";
    const lines = adoptionCardLines(text);
    const summary = h(
      "div",
      { id: "card-summary", class: "card-summary" },
      h("h2", {}, "Card text"),
      ownerLine
        ? h(
            "dl",
            {},
            h("dt", {}, "Name"),
            h("dd", { id: "card-summary-name" }, lines.name),
            h("dt", {}, "Card sentence"),
            h("dd", { id: "card-summary-line" }, ownerLine),
            h("dt", {}, "Note"),
            h("dd", { id: "card-summary-footer", class: "hint" }, lines.footer),
          )
        : h(
            "dl",
            {},
            h("dt", {}, "Name"),
            h("dd", { id: "card-summary-name" }, lines.name),
            h("dt", {}, "Appeal"),
            h("dd", { id: "card-summary-appeal" }, lines.appeal),
            h("dt", {}, "Adoption outlook"),
            h("dd", { id: "card-summary-chance" }, lines.chance),
            h("dt", {}, "Wait band"),
            h("dd", { id: "card-summary-wait" }, lines.wait),
            h("dt", {}, "Description"),
            h("dd", { id: "card-summary-story" }, lines.story),
          ),
      text.notice
        ? h("p", { id: "card-stale", class: "warning", role: "status" }, text.notice, " ", h("a", { href: "/coach" }, "Go to the coach and score again"), ".")
        : null,
      text.warning ? h("p", { id: "card-warning", class: gateLevel === "none" ? "warning hard" : "warning" }, text.warning) : null,
    );
    // Keep the label identical to the text summary.
    card.setAttribute("aria-label", adoptionCardLabel(text));

    const downloadUrl = card.toDataURL("image/png");
    const downloadLink = h(
      "a",
      { class: "button", id: "card-download", href: downloadUrl, download: "furframe-card.png" },
      "Download card (free)",
    );

    const switcher =
      useStart && this.startPhotos.length > 1
        ? h(
            "div",
            { class: "actions", id: "card-photo-switcher" },
            ...this.startPhotos.map((p, idx) =>
              h(
                "button",
                {
                  type: "button",
                  class: p.id === this.startSelectedId ? "button" : "button button-quiet",
                  "aria-pressed": p.id === this.startSelectedId ? "true" : "false",
                  "data-photo-id": p.id,
                  onClick: () => {
                    if (this.cardIsLocked()) return;
                    // Single source of truth: the selected photo changes now, before any redraw.
                    this.startSelectedId = p.id;
                    this.syncPhotoSwitcher(preview);
                    this.requestCardRedraw(preview);
                  },
                },
                h("img", { class: "switcher-thumb", src: p.displayUrl, alt: "" }),
                h("span", {}, `Photo #${idx + 1}`),
              ),
            ),
          )
        : null;

    const skipHost = h("div", { id: "skip-card-host" });
    const previousSkip = preview.querySelector("#skip-card-host");
    if (previousSkip) skipHost.replaceChildren(...Array.from(previousSkip.childNodes));
    const previewNodes: Node[] = [
      card,
      h("div", { class: "actions" }, downloadLink, h("a", { class: "button button-quiet", href: useStart ? "/start" : "/coach" }, "Change photo")),
    ];
    if (switcher) previewNodes.push(switcher);
    previewNodes.push(skipHost, summary);
    preview.replaceChildren(...previewNodes);

    // Right column: waiting pet + simulated fundraising form
    const waitingPanel = document.getElementById("waiting-pet-panel");
    const formHost = document.getElementById("card-form");
    if (!waitingPanel || !formHost) return;

    if (!activePet) {
      waitingPanel.replaceChildren(
        h("div", { class: "panel" }, h("h2", {}, "All demo pets are funded!"), h("p", {}, "Every waiting pet in this session has reached its 30-day care goal.")),
      );
      formHost.replaceChildren();
      return;
    }

    const pctFunded = Math.min(100, Math.round((activePet.fundedCents / Math.max(1, activePet.goalCents)) * 100));
    const reasons = activePet.reasons.length ? activePet.reasons : explainWaitingPet(blankListing(), activePet.fairnessSlot);
    const displayReasons = activePet.fairnessSlot
      ? [
          ...reasons.filter((r) => !r.startsWith("Human fairness rule")).slice(0, 2),
          "Human fairness rule (1 in 5): reserved a slot for a 0–2 month or 60+ month pet because the model under-detects those groups. This rule is set by people, not learned by the model.",
        ]
      : reasons.slice(0, 3);

    const retryWaitingBtn = this.waitingPetsError
      ? h(
          "button",
          {
            type: "button",
            class: "button button-quiet",
            id: "waiting-retry",
            onClick: async () => {
              await this.ensureWaitingPets(true);
              this.requestCardRedraw(preview);
            },
          },
          "Try again",
        )
      : null;

    const waitingNodes: Node[] = [];
    if (this.waitingPetsError) {
      waitingNodes.push(
        h("div", { class: "warning", role: "alert" }, h("p", {}, `Network issue loading live progress (${this.waitingPetsError}). Showing local demo list.`), retryWaitingBtn),
      );
    }
    waitingNodes.push(
      h(
        "article",
        { class: "panel waiting-card", id: "waiting-pet-card", "data-waiting-pet-id": activePet.id },
        h(
          "div",
          { class: "waiting-head" },
          h("img", { class: "waiting-photo", src: activePet.photoUrl, alt: `${activePet.name}, ${activePet.species === 2 ? "cat" : "dog"}` }),
          h(
            "div",
            {},
            h("span", { class: "badge-demo" }, activePet.isLocal ? "Local browser listing" : "Demo listing"),
            h("h2", { id: "waiting-pet-name" }, activePet.name),
            h("p", { class: "hint", id: "waiting-pet-meta" }, `${formatAgeMonths(activePet.ageMonths)} · ${activePet.rescueName}`),
            h("p", { id: "waiting-pet-live", class: "hint", role: "status", "aria-live": "polite" }, ""),
          ),
        ),
        h("p", { id: "waiting-pet-rate" }, waitRateSentence(activePet.pWait100, Boolean(activePet.fairnessSlot))),
        h(
          "p",
          { id: "waiting-pet-goal" },
          h("strong", {}, `30 days of care: ${formatMoney(activePet.goalCents)}. Funded so far: ${formatMoney(activePet.fundedCents)}.`),
        ),
        h(
          "div",
          {
            class: "progress-track",
            id: "waiting-progress",
            role: "progressbar",
            "aria-label": `30-day care funding for ${activePet.name}`,
            "aria-valuenow": String(activePet.fundedCents),
            "aria-valuemin": "0",
            "aria-valuemax": String(activePet.goalCents),
          },
          h("div", { class: "progress-fill", style: `width:${pctFunded}%` }),
        ),
        h(
          "details",
          { class: "why-details", id: "why-this-pet" },
          h("summary", {}, "Why this pet?"),
          h("ul", {}, ...displayReasons.map((reason) => h("li", {}, reason))),
        ),
        h(
          "div",
          { class: "actions" },
          h(
            "button",
            {
              type: "button",
              class: "button button-quiet",
              id: "next-waiting-pet",
              onClick: () => {
                if (this.cardIsLocked()) return;
                if (this.waitingPets.length > 1) {
                  // Text, amount, and the confirm button change in this click. Only the card image waits for fonts/canvas.
                  this.waitingPetIndex = (this.waitingPetIndex + 1) % this.waitingPets.length;
                  this.commitVisiblePetChrome();
                  const live = document.getElementById("waiting-pet-live");
                  const pet = this.currentWaitingPet();
                  if (live && pet) live.textContent = `Now showing ${pet.name}.`;
                  this.requestCardRedraw(preview, { focusId: "next-waiting-pet", announcePet: true });
                }
              },
            },
            "Show me another pet",
          ),
        ),
      ),
    );
    waitingPanel.replaceChildren(...waitingNodes);

    const existingForm = formHost.querySelector("#fundraising-form");
    const mountedPetId = existingForm?.getAttribute("data-waiting-pet-id") ?? null;
    const keepForm = Boolean(existingForm && activePet && mountedPetId === activePet.id);
    if (!keepForm) {
      clearMoneyWidgets();
      await mountFundraisingForm(formHost, {
        waitingPet: activePet,
        current: () => this.currentCardPublishFields(),
        busy: this.cardBusyApi(),
        onFunded: (update) => {
          // Record which pet received how much, then ask the single draw path to redraw.
          const gifted = this.waitingPets.find((pet) => pet.id === update.waitingPetId);
          if (gifted) gifted.fundedCents = update.fundedCents;
          if (useStart && !update.held) this.fundedWaitingPetIds.add(update.waitingPetId);
          this.lastGiftReceipt = { text: update.receiptText, cardPath: update.cardPath, waitingPetId: update.waitingPetId };
          const formHostNow = document.getElementById("card-form");
          if (formHostNow) this.restoreGiftReceipt(formHostNow);
          if (update.fundedCents >= update.goalCents) {
            this.waitingPets = selectWaitingOrder(this.waitingPets);
            this.waitingPetIndex = 0;
          }
          if (this.cardPreviewAlive(preview, gen)) this.requestCardRedraw(preview);
        },
        onSkip: (publishWithoutGift) => {
          const pubBtn = h(
            "button",
            {
              type: "button",
              class: "button button-quiet",
              id: "publish-free-card",
              onClick: async () => {
                if (this.cardIsLocked()) return;
                pubBtn.setAttribute("disabled", "true");
                const path = await publishWithoutGift();
                const host = preview.querySelector("#skip-card-host") ?? skipHost;
                if (path) {
                  host.replaceChildren(
                    h(
                      "div",
                      { class: "delta", id: "skip-confirmation", role: "status" },
                      "Free share card saved (no donation recorded). ",
                      h("a", { href: path, id: "free-share-link" }, "Open shared card"),
                    ),
                  );
                } else {
                  host.append(
                    h("p", { class: "warning", id: "publish-error", role: "alert" }, "Could not publish the share card. Try again."),
                  );
                  if (!this.cardIsLocked()) pubBtn.removeAttribute("disabled");
                }
                this.applyCardLock();
              },
            },
            "Publish free share link (no gift)",
          );
          const host = preview.querySelector("#skip-card-host") ?? skipHost;
          host.replaceChildren(
            h(
              "div",
              { class: "delta", id: "skip-confirmation", role: "status" },
              h("p", {}, "Skipped simulated gift. Your card is free to download above — nothing was charged and no gift was recorded."),
              h("div", { class: "actions" }, pubBtn),
            ),
          );
        },
      });
      formHost.querySelector("#fundraising-form")?.setAttribute("data-waiting-pet-id", activePet.id);
    }
    if (!this.cardPreviewAlive(preview, gen)) return;
    this.restoreGiftReceipt(formHost);
    if (this.cardStateKey() !== stateKey) {
      this.cardRedrawQueued = true;
      return;
    }
    if (restore?.announcePet) {
      const live = document.getElementById("waiting-pet-live");
      if (live) live.textContent = `Now showing ${activePet.name}.`;
    }
    if (restore?.focusId) document.getElementById(restore.focusId)?.focus();
    this.applyCardLock();
  }

  private portraitPage(): HTMLElement {
    const preview = h("div", { id: "portrait-preview", class: "preview gallery" });
    const form = h("div", { id: "portrait-form" });
    const page = h(
      "section",
      { class: "stack" },
      h("h1", {}, "Portrait pack"),
      h(
        "p",
        {},
        "A simulated pay-what-you-want unlock for a pet owner. You get a center-focus photo and two posters, drawn in the browser. The suggested gift is $2 to $3. One hundred percent of a real gift would be framed as a donation to a rescue. This demo does not take payment.",
      ),
      preview,
      form,
    );
    queueMicrotask(() => void this.fillPortrait(preview, form));
    return page;
  }

  private async fillPortrait(preview: HTMLElement, form: HTMLElement) {
    const photo = this.photos[this.cover];
    if (!photo) {
      preview.replaceChildren(h("p", {}, "Add a photo in the coach first."));
      return;
    }
    const [enhanced, adopt, birthday] = await Promise.all([
      drawEnhanced(photo.bitmap),
      drawPoster(photo.bitmap, "adopt", this.listing.name || "This pet"),
      drawPoster(photo.bitmap, "birthday", this.listing.name || "This pet"),
    ]);
    const item = (node: HTMLCanvasElement, name: string) =>
      h(
        "figure",
        {},
        node,
        h("figcaption", {}, h("a", { href: node.toDataURL("image/png"), download: name }, `Download ${name}`)),
      );
    preview.replaceChildren(item(enhanced, "furframe-enhanced.png"), item(adopt, "furframe-adopt-poster.png"), item(birthday, "furframe-birthday-poster.png"));
    await mountMoneyForm(form, {
      kind: "donation",
      petName: () => this.listing.name || "My pet",
    });
  }

  private impactPage(): HTMLElement {
    const host = h("div", { id: "impact-body" }, h("p", {}, "Loading the simulated ledger…"));
    const page = h(
      "section",
      { class: "stack prose" },
      h("h1", {}, "Impact"),
      h(
        "p",
        {},
        "These totals are simulated records stored for the demo. They are not donations. Records flagged by the bot checks are kept and excluded from the totals.",
      ),
      host,
      h("h2", {}, "If this were real"),
      h(
        "p",
        {},
        "PetFinder.my or the shelter would be the merchant of record. Money would go through their existing payment provider to their account, or through a platform that pays verified rescues. FurFrame would only record which card or pet the gift was tied to. Premium unlocks would be pay-what-you-want donations with a perk. Collecting donations for someone else has legal rules. This demo does none of that.",
      ),
      h("h2", {}, "Cost for 1,000 active users a month"),
      h(
        "p",
        {},
        "Assumption: 3 sessions each, about 25 static requests a session, 4 photos scored on the device, and 2 API calls for 30% of users. Static hosting, Worker requests, Turnstile, and D1 stay inside free tiers. Inference costs $0 because it runs on the phone. No paid model API. Total about $0.00.",
      ),
      h(
        "p",
        {},
        "An illustrative guess, labeled as a guess: if 3% of 1,000 users gave $3, that is about $90 against about $0 cost. A pessimistic guess of 1% giving $2 is about $20. Both are assumptions, not a forecast.",
      ),
    );
    queueMicrotask(() => void this.loadImpact(host));
    return page;
  }

  private async loadImpact(host: HTMLElement) {
    try {
      const data = await loadImpactData();
      const rows = data.rescues.length
        ? h(
            "ul",
            {},
            ...data.rescues.map((row) =>
              h(
                "li",
                {},
                `${row.rescue}: ${row.pledgeCount} simulated monthly pledges (${money(row.monthlyCents)} / month), ${row.donationCount} simulated gifts (${money(row.donationCents)}), ${row.cards} published cards.`,
              ),
            ),
          )
        : h("p", {}, "No simulated gifts yet. A pledge you submit, after the bot check, shows up here if it is not held.");
      const nodes: Node[] = [
        h("p", {}, `${data.pledgeCount} pledges, ${money(data.monthlyCents)} a month. ${data.donationCount} one-time simulated gifts, ${money(data.donationCents)}. ${data.cards} cards. ${data.flagged} held for review.`),
      ];
      if (data.local) nodes.push(h("p", { class: "hint" }, "Saved in this browser only. Another device will not see these rows."));
      nodes.push(rows);
      host.replaceChildren(...nodes);
    } catch {
      host.replaceChildren(h("p", { class: "warning" }, "The ledger could not be loaded."));
    }
  }

  private howPage(): HTMLElement {
    const metrics = h("div", { id: "metrics" }, h("p", {}, "Loading validation numbers…"));
    const page = h(
      "section",
      { class: "stack prose" },
      h("h1", {}, "How it works"),
      h("h2", {}, "What is real"),
      h(
        "p",
        {},
        "The photo model and the adoption model run in your browser with onnxruntime-web 1.20.1 on WebAssembly. The fast photo model is EfficientNet-B0 with a small head, about 5.6 MB, int8 weights. The precise model is DINOv2-S, about 22 MB, and loads only if you turn it on. The adoption model is LightGBM, 39 features, about 5.8 MB. A small text model turns the description into one number. Preprocessing matches the training spec: EXIF orientation, the whole image squashed to 224×224 with no crop, RGB divided by 255. Mean and standard deviation sit inside the model.",
      ),
      h("h2", {}, "What is simulated"),
      h(
        "p",
        {},
        "Every pledge, Portrait Pack checkout, and receipt. The three rescue names are fictional. No card number is sent to the server. The test number 4242 4242 4242 4242 is checked in the browser and then discarded. Published cards and pledge metadata are stored so the demo has a ledger. They are not real gifts.",
      ),
      h("h2", {}, "The pet check"),
      h(
        "p",
        {},
        "The fast model also reports dog and cat class mass from its ImageNet head. If those add up to less than 0.3, you get a soft warning. Under 0.1, the page says no dog or cat was found. Some real pets scored as low as 0.02, so the app never blocks you. The appeal number on a non-pet photo does not mean anything.",
      ),
      h("h2", {}, "Tips"),
      h(
        "p",
        {},
        "The twelve flags describe the photo. A model that used only those flags matched the average-score baseline, so the coach does not say a flag is worth a certain number of points. Face and blur had small measured associations. They are reported on this page as associations, with wide uncertainty. The action in the coach is to retake and rescore.",
      ),
      h("h2", {}, "Validation"),
      metrics,
      h("h2", {}, "Cost"),
      h(
        "p",
        {},
        "About $0 per 1,000 active users a month while traffic stays inside Cloudflare's free tiers: static assets, a small Worker for pledges, Turnstile, and D1. Scoring happens on the device. The first visit downloads about 6 MB of runtime plus 5.6 MB for the fast model, then caches them. The 22 MB precise model is optional. Past the free tier, Workers Paid is $5 a month. There is no GPU bill.",
      ),
      h("h2", {}, "Demo photos"),
      h(
        "ul",
        {},
        ...CREDITS.map((credit) =>
          h("li", {}, `${credit.file}. ${credit.author}. ${credit.license}. ${credit.note} `, h("a", { href: credit.url }, "Source")),
        ),
      ),
      h("p", {}, "No PetFinder competition photos or rows are in this site."),
    );
    queueMicrotask(() => void this.loadMetrics(metrics));
    return page;
  }

  private async loadMetrics(host: HTMLElement) {
    try {
      const metrics = (await fetch("/models/metrics.json").then((res) => res.json())) as {
        photo_appeal: {
          baseline_mean: { rmse: number };
          frozen_embedding_ridge: { effb0: { rmse: number; spearman: number }; dino_s: { rmse: number; spearman: number } };
        };
        composition_flags: { mean_auc: { effb0: number; dino_s: number }; auc: { effb0: Record<string, number> } };
        flag_effect_on_pawpularity_ols: { effects: Record<string, { coef_points: number; ci95: number[] }> };
        adoption_speed: {
          baseline_prior: { auc_le30d: number; brier_le30d: number; qwk_argmax: number };
          baseline_logistic_tabular: { auc_le30d: number; qwk_argmax: number };
          lgbm_full_shipped: {
            qwk_argmax: number;
            qwk_thresholds_nested: number;
            auc_le30d: number;
            brier_le30d: number;
            ece_le30d: number;
            ece_le30d_isotonic_nested: number;
            brier_le30d_isotonic_nested: number;
          };
        };
        parity: {
          "onnxruntime_web_1.20.1_wasm_node": {
            lite: { appeal_mean_abs_diff: number; appeal_max_abs_diff: number; ms_per_image_wasm_1thread_node: number };
            pro: { appeal_mean_abs_diff: number; appeal_max_abs_diff: number; ms_per_image_wasm_1thread_node: number };
          };
        };
      };
      const wasm = metrics.parity["onnxruntime_web_1.20.1_wasm_node"];
      const photo = metrics.photo_appeal;
      const adopt = metrics.adoption_speed.lgbm_full_shipped;
      const effects = Object.entries(metrics.flag_effect_on_pawpularity_ols.effects).map(([name, effect]) =>
        h("li", {}, `${name}: ${effect.coef_points.toFixed(2)} points, 95% interval ${effect.ci95[0]!.toFixed(2)} to ${effect.ci95[1]!.toFixed(2)}.`),
      );
      host.replaceChildren(
        h("h3", {}, "Photo appeal, 5-fold GroupKFold, n = 9,912"),
        h(
          "ul",
          {},
          h("li", {}, `Predict the mean: RMSE ${photo.baseline_mean.rmse.toFixed(2)}.`),
          h("li", {}, `Fast model, EfficientNet-B0: RMSE ${photo.frozen_embedding_ridge.effb0.rmse.toFixed(2)}, Spearman ${photo.frozen_embedding_ridge.effb0.spearman.toFixed(2)}.`),
          h("li", {}, `Precise model, DINOv2-S: RMSE ${photo.frozen_embedding_ridge.dino_s.rmse.toFixed(2)}, Spearman ${photo.frozen_embedding_ridge.dino_s.spearman.toFixed(2)}.`),
          h("li", {}, "The 2021 winning ensembles were about 16.8 RMSE. These labels are noisy."),
        ),
        h("h3", {}, "Flags"),
        h(
          "p",
          {},
          `Mean ROC-AUC ${metrics.composition_flags.mean_auc.effb0.toFixed(3)} for the fast model and ${metrics.composition_flags.mean_auc.dino_s.toFixed(3)} for the precise model. Baseline 0.50.`,
        ),
        h("h3", {}, "Flag associations with appeal, not tips"),
        h("ul", {}, ...effects),
        h("h3", {}, "Adoption, StratifiedGroupKFold by RescuerID, n = 14,993"),
        h(
          "ul",
          {},
          h("li", {}, `Class prior: AUC 0.50, QWK 0.`),
          h("li", {}, `Logistic baseline: AUC ${metrics.adoption_speed.baseline_logistic_tabular.auc_le30d.toFixed(3)}, QWK ${metrics.adoption_speed.baseline_logistic_tabular.qwk_argmax.toFixed(3)}.`),
          h("li", {}, `Shipped model: AUC ${adopt.auc_le30d.toFixed(3)}, Brier ${adopt.brier_le30d.toFixed(3)}, QWK ${adopt.qwk_argmax.toFixed(3)} (nested thresholds ${adopt.qwk_thresholds_nested.toFixed(3)}).`),
          h("li", {}, `Calibration: raw ECE ${adopt.ece_le30d.toFixed(3)}, after isotonic ECE ${adopt.ece_le30d_isotonic_nested.toFixed(3)}, Brier ${adopt.brier_le30d_isotonic_nested.toFixed(3)}.`),
        ),
        h("h3", {}, "Browser parity, 50 images, wasm, 1 thread"),
        h(
          "ul",
          {},
          h("li", {}, `Fast model versus fp32: mean absolute appeal difference ${wasm.lite.appeal_mean_abs_diff.toFixed(2)}, max ${wasm.lite.appeal_max_abs_diff.toFixed(2)}. About ${wasm.lite.ms_per_image_wasm_1thread_node.toFixed(0)} ms in Node.`),
          h("li", {}, `Precise model: mean ${wasm.pro.appeal_mean_abs_diff.toFixed(2)}, max ${wasm.pro.appeal_max_abs_diff.toFixed(2)}. About ${wasm.pro.ms_per_image_wasm_1thread_node.toFixed(0)} ms in Node.`),
        ),
      );
    } catch {
      host.replaceChildren(h("p", { class: "warning" }, "Could not load metrics.json."));
    }
  }

  private judgesPage(): HTMLElement {
    return h(
      "section",
      { class: "stack prose" },
      h("h1", {}, "For judges"),
      h("h2", {}, "Start here: 5-step fundraising flow (under 60 seconds)"),
      h(
        "p",
        {},
        "Your pet's best photo helps feed a rescue animal that is likely to wait. Start on the new flow first, or test the rescue intake and photo coach below.",
      ),
      h(
        "div",
        { class: "actions" },
        h("a", { class: "button", href: "/start", id: "judges-start-flow" }, "Start the fundraising flow"),
        h("a", { class: "button button-quiet", href: "/rescue", id: "judges-rescue-flow" }, "Open rescue intake"),
      ),
      h(
        "ol",
        {},
        h("li", {}, "Add 2 to 6 pet photos (or sample photos) on /start. Lite ranks them on-device with gap labels."),
        h("li", {}, "Continue to /card. Download the portrait card for free on the left, and meet one waiting rescue pet on the right."),
        h("li", {}, "Click Show me another pet or open Why this pet? to see plain-language reasons and the 1-in-5 human fairness rule."),
        h("li", {}, "Try the simulated gift ($3 · 6 days / $5 · 10 days / $15 · a full month / Other) with test card 4242 4242 4242 4242, or click Skip and get my card."),
        h("li", {}, "Open the shared card /c/:id. It shows “[Pet] is helping feed [Rescue pet]” only when a gift was recorded, and never when skipped."),
      ),
      h("h2", {}, "Individual sample photos for the start flow"),
      h("p", {}, "Add one sample photo at a time to the /start comparison, including the “Not a pet” photo."),
      h(
        "div",
        { class: "actions", id: "judges-start-samples" },
        ...SAMPLES.map((sample) =>
          h(
            "button",
            { type: "button", class: "button button-quiet", onClick: () => void this.openStartWithSingleSample(sample.id) },
            `Add ${sample.label} to Start`,
          ),
        ),
      ),
      h("h2", {}, "Coach & model checks"),
      h("p", {}, "No login. Every score below is computed in your browser from the public demo photos, which are not from the competition set."),
      h(
        "ol",
        {},
        h("li", {}, "Score the Labrador. Expect a fast-model appeal near 45 and a high dog probability. Canvas resampling can move it by about a point."),
        h("li", {}, "Score the Eiffel Tower. You should see “no dog or cat found”, and the page should still show a number."),
        h("li", {}, "Score the spaniel sample. The listing is thin on purpose. The what-if list should suggest concrete field changes and show a new probability."),
        h("li", {}, "Use Retake and compare the appeal delta. The app will not claim a flag is worth “+X points”."),
        h("li", {}, "Open the card, download the PNG, and publish a share link if you want. The pledge form uses Cloudflare Turnstile when this server has a widget, and an on-page person check when it does not."),
        h("li", {}, "Open Portrait pack and submit the test card 4242 4242 4242 4242. The receipt says simulated."),
        h("li", {}, "Open Impact. Held records are excluded from the totals."),
      ),
      h(
        "div",
        { class: "actions" },
        ...SAMPLES.map((sample) => h("button", { type: "button", class: "button", onClick: () => void this.openSample(sample.id) }, `Score ${sample.label}`)),
      ),
      h("p", {}, "Reference, from the model notes, on the original Wikimedia files with PIL resize: Labrador lite appeal 45.4, dog probability 0.83. Eiffel Tower lite appeal 49.1, dog 0.027, cat 0.001. Your browser will be close, not identical."),
      h("p", {}, h("a", { href: "/how-it-works" }, "Validation numbers and the cost note")),
      h(
        "p",
        {},
        "A full public Kaggle training notebook is not attached. The Kaggle account could not run notebooks (“account is too new”). The metrics on this page are from that offline run. The weights in this repo contain no competition images.",
      ),
    );
  }

  private privacyPage(): HTMLElement {
    return h(
      "section",
      { class: "stack prose" },
      h("h1", {}, "Privacy"),
      h("p", {}, "Photo scoring happens in this browser. The image is not sent to a server unless you press Publish share link. That upload is a resized JPEG of the card photo plus the name, a short story, and the scores."),
      h("p", {}, "A simulated pledge stores the pet name, the fictional rescue, the amount, an optional display name, and whether the bot check held it. The IP address is hashed and not stored in the clear. Card numbers are not sent."),
      h("p", {}, "The listing form is kept in this browser's session storage so a refresh does not clear it. Photos are not stored there."),
      h("p", {}, "There is no account and no ad tracker. When Turnstile is configured, Cloudflare sees that bot check. When it is not, the check stays on this page."),
    );
  }

  private sharePage(id: string): HTMLElement {
    const host = h("div", {}, h("p", {}, "Loading the card…"));
    const page = h("section", { class: "stack" }, h("h1", {}, "Shared card"), host, h("div", { id: "share-pledge" }));
    queueMicrotask(() => void this.loadShare(id, host));
    return page;
  }

  private async loadShare(id: string, host: HTMLElement) {
    if (id === "sample") {
      host.replaceChildren(
        h("p", {}, "This is the built-in sample, not a stored pledge."),
        h("img", { src: "/samples/labrador.jpg", alt: "Yellow Labrador, demo photo" }),
        h("p", {}, "Sunny. Score the sample in the coach for a live number."),
        h("div", { class: "actions" }, h("a", { class: "button", href: "/start", id: "share-make-one" }, "Make one for your pet")),
      );
      return;
    }
    try {
      type WaitingView = {
        id: string;
        name: string;
        rescue_name: string;
        daily_cost_cents: number;
        goal_cents: number;
        funded_cents: number;
        photo_url?: string;
      };
      type CardView = {
        pet_name?: string;
        story?: string;
        appeal?: number | null;
        p30?: number | null;
        wait_band?: string;
        photo_jpeg?: string | null;
        rescue_name?: string;
        waiting_pet_id?: string | null;
        waiting_pet?: WaitingView | null;
        error?: string;
      };
      let card: CardView | null = null;
      let networkError: string | null = null;
      try {
        const response = await fetch(`/api/cards/${encodeURIComponent(id)}`);
        if (response.ok) {
          const remote = (await response.json()) as CardView;
          if (remote.pet_name) card = remote;
        } else if (response.status >= 500) {
          networkError = `Server error (HTTP ${response.status}).`;
        }
      } catch (err) {
        networkError = err instanceof Error ? err.message : "Network error.";
      }
      if (!card) {
        const stored = localCard(id);
        if (!stored) {
          if (networkError) {
            const retryBtn = h(
              "button",
              { type: "button", class: "button button-quiet", id: "share-retry", onClick: () => void this.loadShare(id, host) },
              "Try again",
            );
            host.replaceChildren(h("p", { class: "warning", role: "alert" }, `Could not load that card (${networkError}).`), retryBtn);
            return;
          }
          host.replaceChildren(
            h("p", { class: "warning" }, "Card not found."),
            h("div", { class: "actions" }, h("a", { class: "button", href: "/start", id: "share-make-one" }, "Make one for your pet")),
          );
          return;
        }
        const localPet = stored.waitingPetId ? localWaitingPetById(stored.waitingPetId) : null;
        card = {
          pet_name: stored.petName,
          story: stored.story,
          appeal: stored.appeal,
          p30: stored.p30,
          wait_band: stored.waitBand,
          photo_jpeg: stored.photoJpeg,
          rescue_name: stored.rescueName,
          waiting_pet_id: stored.waitingPetId ?? null,
          waiting_pet: localPet
            ? {
                id: localPet.id,
                name: localPet.name,
                rescue_name: localPet.rescueName,
                daily_cost_cents: localPet.dailyCostCents,
                goal_cents: localPet.goalCents,
                funded_cents: localPet.fundedCents,
                photo_url: localPet.photoUrl,
              }
            : null,
        };
      }

      const petLabel = card.pet_name || "A pet";
      const wp = card.waiting_pet ?? null;
      const cardNodes: Node[] = [h("p", { class: "sim-pill" }, "Simulated demo card. No real money moved.")];
      if (card.photo_jpeg) {
        cardNodes.push(h("img", { class: "share-photo", src: card.photo_jpeg, alt: petLabel }));
      }
      cardNodes.push(h("h2", {}, petLabel));

      // Only show "[Pet] is helping feed [Rescue pet]" when the user actually contributed (not skipped).
      if (wp) {
        const pctFunded = Math.min(100, Math.round((wp.funded_cents / Math.max(1, wp.goal_cents)) * 100));
        cardNodes.push(
          h("p", { id: "share-helping-line", class: "gap-banner" }, `${petLabel} is helping feed ${wp.name}`),
          h(
            "p",
            { id: "share-progress" },
            `30 days of care: ${formatMoney(wp.goal_cents)}. Funded so far: ${formatMoney(wp.funded_cents)}. (${wp.rescue_name})`,
          ),
          h(
            "div",
            {
              class: "progress-track",
              role: "progressbar",
              "aria-label": `30-day care funding for ${wp.name}`,
              "aria-valuenow": String(wp.funded_cents),
              "aria-valuemin": "0",
              "aria-valuemax": String(wp.goal_cents),
            },
            h("div", { class: "progress-fill", style: `width:${pctFunded}%` }),
          ),
        );
      }

      const storyText = (card.story || "").trim();
      const redundantFundedStory =
        wp &&
        (!storyText ||
          storyText.replace(/\.$/, "") === `${petLabel} is helping feed ${wp.name}` ||
          storyText.startsWith(`${petLabel} is meeting ${wp.name}`));
      if (storyText && !redundantFundedStory) {
        cardNodes.push(h("p", {}, storyText));
      }
      cardNodes.push(
        h(
          "p",
          { class: "hint" },
          card.appeal == null ? "" : `Lite appeal ${points(card.appeal)}. `,
          card.p30 == null ? "" : `${pct(card.p30)} chance within 30 days. `,
          card.wait_band || "",
        ),
        h(
          "div",
          { class: "actions" },
          h("a", { class: "button", href: "/start", id: "share-make-one" }, "Make one for your pet"),
        ),
      );
      host.replaceChildren(...cardNodes);
    } catch {
      const retryBtn = h(
        "button",
        { type: "button", class: "button button-quiet", id: "share-retry", onClick: () => void this.loadShare(id, host) },
        "Try again",
      );
      host.replaceChildren(h("p", { class: "warning", role: "alert" }, "Could not load that card."), retryBtn);
    }
  }
}

function money(cents: number): string {
  return `$${(cents / 100).toFixed(cents % 100 === 0 ? 0 : 2)}`;
}

function signed(value: number, digits = 1): string {
  const text = value.toFixed(digits);
  return value > 0 ? `+${text}` : text;
}

function ordinal(value: number): string {
  const mod = value % 100;
  if (mod >= 11 && mod <= 13) return `${value}th`;
  const last = value % 10;
  if (last === 1) return `${value}st`;
  if (last === 2) return `${value}nd`;
  if (last === 3) return `${value}rd`;
  return `${value}th`;
}

function flagWord(probability: number): string {
  if (probability >= 0.65) return "Likely";
  if (probability <= 0.35) return "Unlikely";
  return "Unclear";
}
