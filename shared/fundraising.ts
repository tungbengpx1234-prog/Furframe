import { rescueName, type RescueId } from "./codes.ts";
import type { ListingInput } from "./scoring.ts";

export const BENCHMARK_STATS = {
  top20ModelPct: 41.8,
  top20AgeRulePct: 28.7,
  top20AgeRuleBestTieBreakPct: 31.5,
  top20RandomPct: 20.0,
  pick1In5ModelPct: 52.5,
  /** Exact 1-in-5 fold-matched expectation: age rule 38.7%. */
  pick1In5AgeRulePct: 38.7,
  pick1In5RandomPct: 28.0,
  recallAge0To2Pct: 17.8,
  recallAge24To59Pct: 67.6,
  recallAge60PlusPct: 44.8,
} as const;

export const CARE_DAYS = 30;
export const FAIRNESS_BLOCK_SIZE = 5;
/** Default daily care cost: $0.50, so the 30-day goal is $15. */
export const DEFAULT_DAILY_COST_CENTS = 50;
export const FAIRNESS_SLOT_SENTENCE = "Shown by our fairness rule. The model often misses pets this age.";

/**
 * Wait-over-100-day rates from adopt_train.csv (AdoptionSpeed = 4).
 * Computed by scripts/why-this-pet-stats.py. Rounded to whole percents for UI copy.
 */
export const WAIT_OVER_100_STATS = {
  overallPct: 28,
  age0To2Pct: 17,
  age3To23Pct: 34,
  age24To59Pct: 42,
  age60PlusPct: 31,
  mixedBreedDogPct: 34,
} as const;

export type PhotoGapResult = {
  band: "close" | "slight" | "strong";
  label: string;
};

/** Gap labels between the #1 and #2 photos scored by the Lite model (THIET_KE_LUONG.md). */
export function photoGapLabel(gap: number): PhotoGapResult {
  const diff = Number.isFinite(gap) ? Math.abs(gap) : 0;
  if (diff < 5) {
    return { band: "close", label: "Too close to call. Pick the one you like." };
  }
  if (diff < 10) {
    return { band: "slight", label: "Slightly stronger" };
  }
  return { band: "strong", label: "Stronger photo" };
}

export type WaitBandInfo = {
  inTen: 1 | 3 | 4 | 5 | 7;
  phrase: string;
  sentence: string;
  min: number;
  max: number;
};

export const WAIT_100_BANDS: readonly WaitBandInfo[] = [
  {
    inTen: 1,
    phrase: "about 1 in 10",
    sentence: "In past listings like this, about 1 in 10 were still waiting after 100 days.",
    min: 0,
    max: 0.2,
  },
  {
    inTen: 3,
    phrase: "about 3 in 10",
    sentence: "In past listings like this, about 3 in 10 were still waiting after 100 days.",
    min: 0.2,
    max: 0.35,
  },
  {
    inTen: 4,
    phrase: "about 4 in 10",
    sentence: "May wait longer than most. In past listings like this, about 4 in 10 were still waiting after 100 days.",
    min: 0.35,
    max: 0.5,
  },
  {
    inTen: 5,
    phrase: "about 5 in 10",
    sentence: "Likely to wait. In past listings like this, about 5 in 10 were still waiting after 100 days.",
    min: 0.5,
    max: 0.65,
  },
  {
    inTen: 7,
    phrase: "about 7 in 10",
    sentence: "Likely to wait. In past listings like this, about 7 in 10 were still waiting after 100 days.",
    min: 0.65,
    max: 1.01,
  },
] as const;

/** Maps P(wait > 100 days) to the calibrated "about X in 10" phrase. Never emits raw percentage. */
export function waitRateInTen(pWait100: number): WaitBandInfo {
  const p = Number.isFinite(pWait100) ? Math.min(1, Math.max(0, pWait100)) : 0;
  if (p < 0.2) return WAIT_100_BANDS[0]!;
  if (p < 0.35) return WAIT_100_BANDS[1]!;
  if (p < 0.5) return WAIT_100_BANDS[2]!;
  if (p < 0.65) return WAIT_100_BANDS[3]!;
  return WAIT_100_BANDS[4]!;
}

/** Opening copy for a waiting pet. Fairness-slot pets use the fairness sentence instead of the rate line. */
export function waitRateSentence(pWait100: number, fairnessSlot = false): string {
  if (fairnessSlot) return FAIRNESS_SLOT_SENTENCE;
  return waitRateInTen(pWait100).sentence;
}

/**
 * Short model reason shown directly under the waiting pet photo on the shared card.
 * Uses the same calibrated "about X in 10" band as waitRateSentence; fairness-slot pets
 * keep the fairness sentence. It describes past listings only and makes no claim about gifts.
 */
export function waitRateShortSentence(pWait100: number, fairnessSlot = false): string {
  if (fairnessSlot) return FAIRNESS_SLOT_SENTENCE;
  const phrase = waitRateInTen(pWait100).phrase;
  return `${phrase.charAt(0).toUpperCase()}${phrase.slice(1)} similar pets were still waiting after 100 days.`;
}

export function goalCentsForDaily(dailyCostCents: number): number {
  return Math.max(0, Math.round(dailyCostCents)) * CARE_DAYS;
}

export function donationPresetLabel(amountCents: number, dailyCostCents: number): string {
  const days = dailyCostCents > 0 ? amountCents / dailyCostCents : 0;
  if (Math.abs(days - CARE_DAYS) < 0.05) return `${formatMoney(amountCents)} · a full month`;
  return `${formatMoney(amountCents)} · ${formatDaysForAmount(amountCents, dailyCostCents)}`;
}

export function formatMoney(cents: number): string {
  const safe = Math.max(0, Math.round(cents));
  return `$${(safe / 100).toFixed(safe % 100 === 0 ? 0 : 2)}`;
}

export function formatDaysForAmount(amountCents: number, dailyCostCents: number): string {
  if (dailyCostCents <= 0 || amountCents <= 0) return "0 days";
  const days = amountCents / dailyCostCents;
  if (Math.abs(days - 1) < 0.01) return "1 day";
  if (Math.abs(days - Math.round(days)) < 0.05) {
    const rounded = Math.round(days);
    return rounded === 1 ? "1 day" : `${rounded} days`;
  }
  return `${days.toFixed(1)} days`;
}

export function formatAgeMonths(ageMonths: number): string {
  if (ageMonths <= 0) return "Under 1 month";
  if (ageMonths === 1) return "1 month";
  if (ageMonths < 24) return `${ageMonths} months`;
  const years = Math.floor(ageMonths / 12);
  const rem = ageMonths % 12;
  if (rem === 0) return `${years} years (${ageMonths} mo)`;
  return `${years} yr ${rem} mo`;
}

/** Protected age groups where the model under-detects long waits (0–2 mo and 60+ mo). */
export function isFairnessProtectedAge(ageMonths: number): boolean {
  return ageMonths <= 2 || ageMonths >= 60;
}

export type WaitingPet = {
  id: string;
  name: string;
  species: 1 | 2;
  ageMonths: number;
  rescueId: RescueId;
  rescueName: string;
  photoUrl: string;
  dailyCostCents: number;
  goalCents: number;
  fundedCents: number;
  pWait100: number;
  reasons: string[];
  isDemo: boolean;
  isLocal?: boolean;
  fairnessSlot?: boolean;
};

export type DemoWaitingPetSpec = {
  id: string;
  name: string;
  rescueId: RescueId;
  photoUrl: string;
  dailyCostCents: number;
  /** Computed by public/models/furframe_adoption_lgbm.onnx (verified by tests/fundraising.test.ts). */
  pWait100: number;
  listing: ListingInput;
};

function waitRateReason(groupPct: number, groupLabel: string): string {
  return `In past listings, ${groupPct}% of ${groupLabel} waited more than 100 days, against ${WAIT_OVER_100_STATS.overallPct}% overall.`;
}

/** Build 2-3 plain-language reasons that can be checked from adopt_train.csv. */
export function explainWaitingPet(listing: ListingInput, fairnessSlot = false): string[] {
  const reasons: string[] = [];
  if (listing.ageMonths >= 24 && listing.ageMonths <= 59) {
    reasons.push(waitRateReason(WAIT_OVER_100_STATS.age24To59Pct, "pets aged 2 to 5 years"));
  } else if (listing.ageMonths >= 3 && listing.ageMonths <= 23) {
    reasons.push(waitRateReason(WAIT_OVER_100_STATS.age3To23Pct, "pets aged 3 to 23 months"));
  }
  if (listing.species === 1 && listing.breed1 === 307) {
    reasons.push(waitRateReason(WAIT_OVER_100_STATS.mixedBreedDogPct, "mixed-breed dogs"));
  }
  if (reasons.length < 2) {
    reasons.push("Ranked using listing, text and photo-derived inputs; these are descriptive dataset associations, not causal explanations.");
  }
  if (fairnessSlot) {
    return [
      ...reasons.slice(0, 2),
      "Human fairness rule (1 in 5): reserved a slot for a 0–2 month or 60+ month pet because the model under-detects those groups. This rule is set by people, not learned by the model.",
    ];
  }
  return reasons.slice(0, 3);
}

/**
 * Select and order waiting pets:
 * 1. Only pets that have not yet reached their 30-day care goal.
 * 2. Sorted descending by P(wait > 100 days).
 * 3. Reserve 1 slot in every 5 introductions for 0–2 month or 60+ month pets
 *    (human-set fairness rule, not learned by the model).
 * 4. Once a pet reaches its goal, it drops out and yields to the next pet.
 */
export function selectWaitingOrder<T extends WaitingPet>(pets: readonly T[]): T[] {
  const unfunded = pets
    .filter((p) => p.fundedCents < p.goalCents)
    .slice()
    .sort((a, b) => (b.pWait100 !== a.pWait100 ? b.pWait100 - a.pWait100 : a.id.localeCompare(b.id)));

  const remaining = unfunded.map((p) => ({ ...p, fairnessSlot: false }));
  const ordered: T[] = [];

  while (remaining.length > 0) {
    const block: T[] = [];
    let hasProtected = false;

    for (let slot = 0; slot < FAIRNESS_BLOCK_SIZE && remaining.length > 0; slot++) {
      const isLastSlotInBlock = slot === FAIRNESS_BLOCK_SIZE - 1;
      if (isLastSlotInBlock && !hasProtected) {
        const idx = remaining.findIndex((p) => isFairnessProtectedAge(p.ageMonths));
        if (idx >= 0) {
          const picked = remaining.splice(idx, 1)[0]!;
          picked.fairnessSlot = true;
          block.push(picked);
          hasProtected = true;
          continue;
        }
      }
      const next = remaining.shift()!;
      if (isFairnessProtectedAge(next.ageMonths)) hasProtected = true;
      block.push(next);
    }

    ordered.push(...block);
  }

  return ordered;
}

const DEMO_BASE = {
  breed2: 0,
  color3: 0,
  videoAmt: 0,
  photoAmt: 1,
  quantity: 1,
  state: 41326,
  health: 1,
} satisfies Partial<ListingInput>;

export const DEMO_WAITING_PET_SPECS: readonly DemoWaitingPetSpec[] = [
  {
    id: "wait-bruno",
    name: "Bruno",
    rescueId: "raintree",
    photoUrl: "/samples/bruno-retriever.jpg",
    dailyCostCents: DEFAULT_DAILY_COST_CENTS,
    pWait100: 0.218783,
    listing: {
      ...DEMO_BASE,
      name: "Bruno",
      species: 1,
      ageMonths: 42,
      breed1: 307,
      gender: 1,
      color1: 4,
      color2: 0,
      size: 3,
      fur: 1,
      vaccinated: 1,
      dewormed: 1,
      sterilized: 2,
      fee: 0,
      description: "Adult dog.",
    },
  },
  {
    id: "wait-tessa",
    name: "Tessa",
    rescueId: "raintree",
    photoUrl: "/samples/tessa-mixed.jpg",
    dailyCostCents: DEFAULT_DAILY_COST_CENTS,
    pWait100: 0.879321,
    listing: {
      ...DEMO_BASE,
      name: "Tessa",
      species: 1,
      ageMonths: 36,
      breed1: 307,
      gender: 2,
      color1: 2,
      color2: 7,
      size: 2,
      fur: 2,
      vaccinated: 3,
      dewormed: 2,
      sterilized: 2,
      fee: 50,
      description: "Friendly adult dog looking for a yard.",
    },
  },
  {
    id: "wait-bobby",
    name: "Bobby",
    rescueId: "harbor",
    photoUrl: "/samples/mixed-dog.jpg",
    dailyCostCents: DEFAULT_DAILY_COST_CENTS,
    pWait100: 0.693377,
    listing: {
      ...DEMO_BASE,
      name: "Bobby",
      species: 1,
      ageMonths: 72,
      breed1: 307,
      gender: 1,
      color1: 2,
      color2: 7,
      size: 3,
      fur: 1,
      vaccinated: 1,
      dewormed: 1,
      sterilized: 1,
      fee: 0,
      description:
        "Bobby is a calm six-year-old mixed-breed dog who walks gently on a leash and naps beside his foster desk.",
    },
  },
  {
    id: "wait-nori",
    name: "Nori",
    rescueId: "eastmarket",
    photoUrl: "/samples/nori-tabby.jpg",
    dailyCostCents: DEFAULT_DAILY_COST_CENTS,
    pWait100: 0.367637,
    listing: {
      ...DEMO_BASE,
      name: "Nori",
      species: 2,
      ageMonths: 30,
      breed1: 266,
      gender: 1,
      color1: 2,
      color2: 1,
      size: 2,
      fur: 1,
      vaccinated: 1,
      dewormed: 1,
      sterilized: 1,
      fee: 0,
      description: "Quiet adult tabby who prefers an indoor home.",
    },
  },
  {
    id: "wait-marigold",
    name: "Marigold",
    rescueId: "eastmarket",
    photoUrl: "/samples/calico.jpg",
    dailyCostCents: DEFAULT_DAILY_COST_CENTS,
    pWait100: 0.627773,
    listing: {
      ...DEMO_BASE,
      name: "Marigold",
      species: 2,
      ageMonths: 84,
      breed1: 266,
      gender: 2,
      color1: 1,
      color2: 5,
      size: 2,
      fur: 1,
      vaccinated: 1,
      dewormed: 1,
      sterilized: 1,
      fee: 0,
      description: "Marigold is a seven-year-old calico cat who likes sunny corners and quiet company.",
    },
  },
  {
    id: "wait-iris",
    name: "Iris",
    rescueId: "harbor",
    photoUrl: "/samples/tabby-blue.jpg",
    dailyCostCents: DEFAULT_DAILY_COST_CENTS,
    pWait100: 0.421101,
    listing: {
      ...DEMO_BASE,
      name: "Iris",
      species: 2,
      ageMonths: 66,
      breed1: 266,
      gender: 2,
      color1: 6,
      color2: 7,
      size: 2,
      fur: 2,
      vaccinated: 1,
      dewormed: 1,
      sterilized: 1,
      fee: 0,
      description: "Iris is five and a half years old, steady around visitors, and happiest on a soft blanket.",
    },
  },
  {
    id: "wait-pip",
    name: "Pip",
    rescueId: "harbor",
    photoUrl: "/samples/puppy.jpg",
    dailyCostCents: DEFAULT_DAILY_COST_CENTS,
    pWait100: 0.057239,
    listing: {
      ...DEMO_BASE,
      name: "Pip",
      species: 1,
      ageMonths: 2,
      breed1: 307,
      gender: 1,
      color1: 6,
      color2: 7,
      size: 2,
      fur: 2,
      vaccinated: 2,
      dewormed: 1,
      sterilized: 2,
      fee: 0,
      description: "Pip is a two-month-old mixed-breed puppy learning basic indoor routines.",
    },
  },
  {
    id: "wait-clove",
    name: "Clove",
    rescueId: "eastmarket",
    photoUrl: "/samples/kitten.jpg",
    dailyCostCents: DEFAULT_DAILY_COST_CENTS,
    pWait100: 0.297447,
    listing: {
      ...DEMO_BASE,
      name: "Clove",
      species: 2,
      ageMonths: 2,
      breed1: 266,
      gender: 2,
      color1: 2,
      color2: 7,
      size: 1,
      fur: 1,
      vaccinated: 2,
      dewormed: 1,
      sterilized: 2,
      fee: 0,
      description: "Clove is a two-month-old kitten who is litter trained and curious.",
    },
  },
];

export function demoWaitingPets(): WaitingPet[] {
  return DEMO_WAITING_PET_SPECS.map((spec) => ({
    id: spec.id,
    name: spec.name,
    species: spec.listing.species,
    ageMonths: spec.listing.ageMonths,
    rescueId: spec.rescueId,
    rescueName: rescueName(spec.rescueId) ?? "Harbor Lane Rescue (demo)",
    photoUrl: spec.photoUrl,
    dailyCostCents: spec.dailyCostCents,
    goalCents: goalCentsForDaily(spec.dailyCostCents),
    fundedCents: 0,
    pWait100: spec.pWait100,
    reasons: explainWaitingPet(spec.listing, false),
    isDemo: true,
  }));
}
