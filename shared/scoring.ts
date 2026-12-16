/** Adoption features, calibration, percentiles, and what-if edits.
 * Image preprocessing stays in the browser. This file is pure numbers.
 */

export type Prep = {
  image_models: {
    flag_order: string[];
    lite: { appeal_percentiles: number[] };
    pro: { appeal_percentiles: number[] };
    pet_gate: { score: string; suggested: string };
  };
  adoption_model: {
    feature_order: string[];
    breed1_freq: Record<string, number>;
    isotonic: { iso_x: number[]; iso_y: number[] };
    expected_class_thresholds: { thresholds: number[] };
  };
};

export type ListingInput = {
  name: string;
  species: 1 | 2;
  ageMonths: number;
  breed1: number;
  breed2: number;
  gender: number;
  color1: number;
  color2: number;
  color3: number;
  size: number;
  fur: number;
  vaccinated: number;
  dewormed: number;
  sterilized: number;
  health: number;
  quantity: number;
  fee: number;
  state: number;
  videoAmt: number;
  photoAmt: number;
  description: string;
};

export type LitePhoto = {
  appeal: number;
  flags: number[];
  petProb: number;
};

export const WAIT_LABELS = [
  "Likely the same day",
  "Likely within a week",
  "Likely within 8–30 days",
  "Likely about 1–3 months",
  "May still be waiting after 3 months",
] as const;

export const CLASS_LABELS = [
  "Same day",
  "1–7 days",
  "8–30 days",
  "31–90 days",
  "No adoption after 100 days",
] as const;

export function clamp01(x: number): number {
  if (x < 0) return 0;
  if (x > 1) return 1;
  return x;
}

export function piecewiseLinear(x: number, xs: number[], ys: number[]): number {
  if (xs.length === 0 || ys.length === 0) return x;
  if (!Number.isFinite(x) || x <= xs[0]!) return ys[0]!;
  const last = xs.length - 1;
  if (x >= xs[last]!) return ys[Math.min(last, ys.length - 1)]!;
  let lo = 0;
  let hi = last;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (xs[mid]! <= x) lo = mid;
    else hi = mid - 1;
  }
  const x0 = xs[lo]!;
  const x1 = xs[lo + 1]!;
  const y0 = ys[lo]!;
  const y1 = ys[Math.min(lo + 1, ys.length - 1)]!;
  if (x1 === x0) return y0;
  const t = (x - x0) / (x1 - x0);
  return y0 + t * (y1 - y0);
}

/** Index in a 101-point percentile table (0th through 100th). */
export function appealPercentile(score: number, table: number[]): number {
  if (table.length === 0) return 0;
  if (score <= table[0]!) return 0;
  const last = table.length - 1;
  if (score >= table[last]!) return last;
  let lo = 0;
  let hi = last;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (table[mid]! <= score) lo = mid;
    else hi = mid - 1;
  }
  const span = table[lo + 1]! - table[lo]!;
  const frac = span === 0 ? 0 : (score - table[lo]!) / span;
  return lo + frac;
}

export function isMixedBreed(breed1: number, breed2: number): number {
  if (breed1 === 307) return 1;
  if (breed2 > 0 && breed2 !== breed1) return 1;
  return 0;
}

export function buildFeatureMap(
  listing: ListingInput,
  photo: LitePhoto | null,
  text: number,
  prep: Prep,
): Record<string, number> {
  const flags = prep.image_models.flag_order;
  const freq = prep.adoption_model.breed1_freq[String(listing.breed1)] ?? 0;
  const map: Record<string, number> = {
    Type: listing.species,
    Age: listing.ageMonths,
    Breed1: listing.breed1,
    Breed2: listing.breed2,
    Gender: listing.gender,
    Color1: listing.color1,
    Color2: listing.color2,
    Color3: listing.color3,
    MaturitySize: listing.size,
    FurLength: listing.fur,
    Vaccinated: listing.vaccinated,
    Dewormed: listing.dewormed,
    Sterilized: listing.sterilized,
    Health: listing.health,
    Quantity: listing.quantity,
    Fee: listing.fee,
    State: listing.state,
    VideoAmt: listing.videoAmt,
    PhotoAmt: listing.photoAmt,
    is_mixed: isMixedBreed(listing.breed1, listing.breed2),
    breed1_freq: freq,
    has_name: listing.name.trim() ? 1 : 0,
    desc_chars: listing.description.length,
    desc_words: listing.description.trim() ? listing.description.trim().split(/\s+/).length : 0,
    text_score: text,
  };
  if (!photo) {
    map.img_appeal = Number.NaN;
    map.img_pet_prob = Number.NaN;
    for (const flag of flags) map[`img_${flag.replaceAll(" ", "_")}`] = Number.NaN;
  } else {
    map.img_appeal = photo.appeal;
    map.img_pet_prob = photo.petProb;
    flags.forEach((flag, i) => {
      map[`img_${flag.replaceAll(" ", "_")}`] = photo.flags[i] ?? Number.NaN;
    });
  }
  return map;
}

export function packFeatures(map: Record<string, number>, order: string[]): Float32Array {
  const out = new Float32Array(order.length);
  order.forEach((name, i) => {
    const value = map[name];
    out[i] = value === undefined ? Number.NaN : value;
  });
  return out;
}

export function p30FromProbs(probs: ArrayLike<number>, prep: Prep): { raw: number; calibrated: number } {
  const raw = (probs[0] ?? 0) + (probs[1] ?? 0) + (probs[2] ?? 0);
  const { iso_x, iso_y } = prep.adoption_model.isotonic;
  return { raw, calibrated: clamp01(piecewiseLinear(raw, iso_x, iso_y)) };
}

export function waitFromProbs(probs: ArrayLike<number>, prep: Prep): { index: number; expected: number; label: string } {
  let expected = 0;
  for (let k = 0; k < 5; k++) expected += k * (probs[k] ?? 0);
  const thresholds = prep.adoption_model.expected_class_thresholds.thresholds;
  let index = 0;
  for (const threshold of thresholds) if (threshold < expected) index += 1;
  return { index, expected, label: WAIT_LABELS[index] ?? WAIT_LABELS[4] };
}

export type WhatIf = {
  id: string;
  title: string;
  detail: string;
  map: Record<string, number>;
};

const LONGER_TEXT =
  " Friendly and healthy, looking for a patient home with time to settle in. Good with a calm daily routine and ready to meet new people.";

/** Candidate single-field edits. The caller reruns the model and keeps the ones that help. */
export function whatIfCandidates(
  listing: ListingInput,
  baseMap: Record<string, number>,
  photos: LitePhoto[],
  coverIndex: number,
  scoreText: (description: string) => number,
): WhatIf[] {
  const out: WhatIf[] = [];
  const push = (id: string, title: string, detail: string, edit: (map: Record<string, number>) => void) => {
    const map = { ...baseMap };
    edit(map);
    out.push({ id, title, detail, map });
  };

  if (listing.sterilized !== 1) {
    push(
      "sterilized",
      "Mark sterilized as yes",
      "Set sterilization to yes and rescore. Only useful if that is actually true.",
      (map) => {
        map.Sterilized = 1;
      },
    );
  }
  if (listing.vaccinated !== 1) {
    push(
      "vaccinated",
      "Mark vaccinated as yes",
      "Set vaccination to yes and rescore. Only useful if that is actually true.",
      (map) => {
        map.Vaccinated = 1;
      },
    );
  }
  if (listing.dewormed !== 1) {
    push(
      "dewormed",
      "Mark dewormed as yes",
      "Set dewormed to yes and rescore. Only useful if that is actually true.",
      (map) => {
        map.Dewormed = 1;
      },
    );
  }
  if (listing.health !== 1) {
    push(
      "health",
      "Mark health as healthy",
      "Set health to healthy and rescore. Do not hide a real health need.",
      (map) => {
        map.Health = 1;
      },
    );
  }
  if (listing.fee > 0) {
    push(
      "fee",
      "List the fee as free",
      "Set the fee to 0 MYR and rescore. The model saw 2019 ringgit amounts.",
      (map) => {
        map.Fee = 0;
      },
    );
  }
  if (listing.quantity > 1) {
    push(
      "quantity",
      "List one pet instead of a group",
      "Set quantity to 1. Groups were slower in the 2019 data. Split the listing only if you really can.",
      (map) => {
        map.Quantity = 1;
        if (listing.gender === 3) map.Gender = 1;
      },
    );
  }
  const morePhotos = Math.min(30, Math.max(listing.photoAmt, photos.length) + 3);
  if (morePhotos > listing.photoAmt) {
    push(
      "photos",
      `Say there are ${morePhotos} photos`,
      "Add three to the photo count and rescore. Upload the real extra photos too. The cover photo's scores stay the same in this edit.",
      (map) => {
        map.PhotoAmt = morePhotos;
      },
    );
  }
  const words = listing.description.trim() ? listing.description.trim().split(/\s+/).length : 0;
  if (words < 25) {
    const next = `${listing.description.trim()} ${LONGER_TEXT.trim()}`.trim();
    push(
      "description",
      "Add a short paragraph",
      "Rescore with a longer sample paragraph appended. Rewrite it in your own words before you publish. This is not an automatic rewrite.",
      (map) => {
        map.desc_chars = next.length;
        map.desc_words = next.split(/\s+/).length;
        map.text_score = scoreText(next);
      },
    );
  }
  if (!listing.name.trim()) {
    push(
      "name",
      "Give the pet a name",
      "Set has_name to yes and rescore.",
      (map) => {
        map.has_name = 1;
      },
    );
  }
  photos.forEach((photo, index) => {
    if (index === coverIndex || !photo) return;
    push(
      `cover-${index}`,
      `Use photo ${index + 1} as the cover`,
      "Swap the cover photo's model features and rescore. Appeal and adoption can disagree. Compare both.",
      (map) => {
        applyPhoto(map, photo);
      },
    );
  });
  return out;
}

function applyPhoto(map: Record<string, number>, photo: LitePhoto): void {
  map.img_appeal = photo.appeal;
  map.img_pet_prob = photo.petProb;
  const names = [
    "img_Subject_Focus",
    "img_Eyes",
    "img_Face",
    "img_Near",
    "img_Action",
    "img_Accessory",
    "img_Group",
    "img_Collage",
    "img_Human",
    "img_Occlusion",
    "img_Info",
    "img_Blur",
  ];
  names.forEach((name, i) => {
    map[name] = photo.flags[i] ?? Number.NaN;
  });
}

export type FlagTip = {
  flag: string;
  title: string;
  body: string;
};

type FlagRule = {
  flag: string;
  title: string;
  /** Tip when the probability is on the unwanted side of this cutoff. */
  wantHigh: boolean;
  cutoff: number;
  body: string;
};

const FLAG_RULES: FlagRule[] = [
  {
    flag: "Subject Focus",
    title: "Let the pet stand out",
    wantHigh: true,
    cutoff: 0.3,
    body: "The background may be competing with the animal. A plainer setting helps the pet read as the subject. Retake and rescore. This flag is not a point bonus.",
  },
  {
    flag: "Eyes",
    title: "Get the eyes clearer",
    wantHigh: true,
    cutoff: 0.4,
    body: "The eyes may be turned away, shut, or soft. A brighter retake with the eyes open is worth scoring again. Do not add points for this flag. On the training data, eye visibility alone did not raise appeal.",
  },
  {
    flag: "Face",
    title: "Show the face",
    wantHigh: true,
    cutoff: 0.45,
    body: "The face may be hidden, cropped, or turned. A clear front-facing face had a small association with attention in the training data. We do not add that association to your score. Rescore the retake and read the new number.",
  },
  {
    flag: "Near",
    title: "Step closer",
    wantHigh: true,
    cutoff: 0.4,
    body: "The pet looks small in the frame. Move closer so the animal fills more of the photo, then rescore. Very wide shots are squashed by the model, which does not crop.",
  },
  {
    flag: "Blur",
    title: "Retake for sharpness",
    wantHigh: false,
    cutoff: 0.45,
    body: "This looks blurred or noisy. More light and a steadier hold are worth trying. Blur was associated with lower attention in the training data. The next score, not a fixed bonus, tells you what changed.",
  },
  {
    flag: "Human",
    title: "Try the pet on their own",
    wantHigh: false,
    cutoff: 0.5,
    body: "A person is prominent in the frame. A photo of the pet alone is usually easier to read as a listing. Rescore that version.",
  },
  {
    flag: "Collage",
    title: "Use one unedited photo",
    wantHigh: false,
    cutoff: 0.45,
    body: "This looks like a collage, a screenshot, or a heavy edit. Listings do better with a single photograph. Rescore the clean frame.",
  },
  {
    flag: "Occlusion",
    title: "Clear what blocks the pet",
    wantHigh: false,
    cutoff: 0.45,
    body: "Something may be covering the animal. Move the foreground out of the way and rescore.",
  },
  {
    flag: "Info",
    title: "Remove text on the photo",
    wantHigh: false,
    cutoff: 0.45,
    body: "Text or a graphic may be sitting on the picture. Upload a clean photo and rescore. Put the story in the description, not on the image.",
  },
];

export function flagTips(flagOrder: string[], probs: number[]): FlagTip[] {
  const ranked: { tip: FlagTip; urgency: number }[] = [];
  for (const rule of FLAG_RULES) {
    const index = flagOrder.indexOf(rule.flag);
    if (index < 0) continue;
    const p = probs[index] ?? 0;
    const urgency = rule.wantHigh ? rule.cutoff - p : p - rule.cutoff;
    if (urgency <= 0) continue;
    ranked.push({ tip: { flag: rule.flag, title: rule.title, body: rule.body }, urgency });
  }
  ranked.sort((a, b) => b.urgency - a.urgency);
  return ranked.slice(0, 3).map((row) => row.tip);
}

export function flagNotes(flagOrder: string[], probs: number[]): string[] {
  const notes: string[] = [];
  const at = (name: string) => {
    const i = flagOrder.indexOf(name);
    return i < 0 ? 0 : (probs[i] ?? 0);
  };
  if (at("Group") >= 0.5) {
    notes.push("The photo may show more than one animal. If this listing is for one pet, crop to that pet and rescore.");
  }
  if (at("Accessory") >= 0.55) {
    notes.push("There may be an accessory, costume, or digital sticker. A plain photo is easier to trust. Rescore if you remove it.");
  }
  if (at("Action") >= 0.4) {
    notes.push("The pet may be mid-motion. That can be lively, and it can also be soft. If the face is blurry, take a still frame and rescore.");
  }
  return notes;
}

export function photoGeometryNotes(width: number, height: number): string[] {
  const notes: string[] = [];
  if (width < 400 || height < 400) {
    notes.push("This file is small, so it will look soft when a listing enlarges it. A larger original is worth a retake if you have one.");
  }
  const aspect = width / Math.max(1, height);
  if (aspect > 2.1 || aspect < 0.48) {
    notes.push("This frame is very wide or very tall. The model squashes the whole image to a square and does not crop. A tighter photo is easier for people, and for the score, to read.");
  }
  return notes;
}

export function petGate(petProb: number): { level: "ok" | "soft" | "none"; message: string } {
  if (petProb < 0.1) {
    return {
      level: "none",
      message: "No dog or cat found. The appeal number on this photo is not meaningful. You can still read it, and you are not blocked.",
    };
  }
  if (petProb < 0.3) {
    return {
      level: "soft",
      message: "We are not sure this is a dog or cat. Some real pets score low, so this is a warning, not a block. Glance at the photo before you trust the number.",
    };
  }
  return { level: "ok", message: "" };
}
