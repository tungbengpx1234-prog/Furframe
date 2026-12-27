import {
  DEMO_WAITING_PET_SPECS,
  demoWaitingPets,
  explainWaitingPet,
  goalCentsForDaily,
  type WaitingPet,
} from "../shared/fundraising";
import { heuristicFlags, parseWrite, WRITE_LIMIT, WRITE_WINDOW_MS, type WriteBody } from "../shared/ledger";

const KEY = "furframe-browser-ledger";
const LOCAL_PETS_KEY = "furframe-local-waiting-pets";

export type BrowserRow = {
  id: string;
  kind: "pledge" | "donation" | "card";
  createdAt: number;
  amountCents: number | null;
  rescueName: string;
  petName: string;
  displayName: string;
  story: string;
  flagged: boolean;
  reasons: string[];
  appeal: number | null;
  p30: number | null;
  waitBand: string;
  photoJpeg: string | null;
  waitingPetId?: string | null;
  idempotencyKey?: string | null;
};

export type ImpactBody = {
  simulated: true;
  local: boolean;
  monthlyCents: number;
  pledgeCount: number;
  donationCents: number;
  donationCount: number;
  cards: number;
  flagged: number;
  rescues: { rescue: string; monthlyCents: number; pledgeCount: number; donationCents: number; donationCount: number; cards: number }[];
};

function loadRows(): BrowserRow[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as BrowserRow[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function storeRows(rows: BrowserRow[]) {
  const slim = rows.map((row) => ({ ...row, photoJpeg: row.photoJpeg && row.photoJpeg.length > 400_000 ? null : row.photoJpeg }));
  localStorage.setItem(KEY, JSON.stringify(slim));
}

export function loadLocalRescuePets(): WaitingPet[] {
  try {
    const raw = localStorage.getItem(LOCAL_PETS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as WaitingPet[];
    if (!Array.isArray(parsed)) return [];
    return parsed.map((p) => ({ ...p, isDemo: false, isLocal: true }));
  } catch {
    return [];
  }
}

export function saveLocalRescuePet(pet: WaitingPet): WaitingPet[] {
  const existing = loadLocalRescuePets().filter((p) => p.id !== pet.id);
  const next = [{ ...pet, isDemo: false, isLocal: true }, ...existing];
  localStorage.setItem(LOCAL_PETS_KEY, JSON.stringify(next));
  return next;
}

export function localFundedByPet(): Map<string, number> {
  const map = new Map<string, number>();
  for (const row of loadRows()) {
    if (row.flagged || row.kind !== "donation" || !row.waitingPetId) continue;
    map.set(row.waitingPetId, (map.get(row.waitingPetId) ?? 0) + (row.amountCents ?? 0));
  }
  return map;
}

type BrowserWriteOk = {
  ok: true;
  id: string;
  held: boolean;
  reasons: string[];
  rescueName: string;
  path: string | null;
  waitingPetId: string | null;
  amountCents: number | null;
  goalCents: number | null;
  fundedCents: number | null;
  remainingCents: number | null;
};

function resultFromRow(row: BrowserRow): BrowserWriteOk {
  let goalCents: number | null = null;
  let fundedCents: number | null = null;
  let remainingCents: number | null = null;
  if (row.waitingPetId) {
    const pet = [...demoWaitingPets(), ...loadLocalRescuePets()].find((item) => item.id === row.waitingPetId);
    if (pet) {
      goalCents = pet.goalCents || goalCentsForDaily(pet.dailyCostCents);
      fundedCents = localFundedByPet().get(pet.id) ?? 0;
      remainingCents = Math.max(0, goalCents - fundedCents);
    }
  }
  return {
    ok: true,
    id: row.id,
    held: row.flagged,
    reasons: row.reasons,
    rescueName: row.rescueName,
    path: row.kind === "card" ? `/c/${row.id}` : null,
    waitingPetId: row.waitingPetId ?? null,
    amountCents: row.amountCents,
    goalCents,
    fundedCents,
    remainingCents,
  };
}

function previousBrowserCheckout(key: string): BrowserWriteOk | null {
  const row = loadRows().find((item) => item.idempotencyKey === key);
  return row ? resultFromRow(row) : null;
}

export function saveBrowserWrite(
  body: WriteBody,
  issuedAt: number,
):
  | BrowserWriteOk
  | { ok: false; error: string } {
  const parsed = parseWrite(body);
  if (!parsed.ok) return parsed;
  const rawKey = (body as { idempotencyKey?: unknown }).idempotencyKey;
  const idempotencyKey = parsed.value.kind === "donation" && typeof rawKey === "string" ? rawKey : "";
  if (idempotencyKey) {
    const previous = previousBrowserCheckout(idempotencyKey);
    if (previous) return previous;
  }
  const rows = loadRows();
  const now = Date.now();
  const since = now - WRITE_WINDOW_MS;
  if (rows.filter((row) => row.createdAt > since).length >= WRITE_LIMIT) {
    return { ok: false, error: "Too many saves from this browser. Wait a few minutes." };
  }

  let effectiveAmount = parsed.value.amountCents;
  let rescueName = parsed.value.rescueName;
  let goalCents: number | null = null;
  let fundedBefore = 0;

  if (parsed.value.waitingPetId) {
    const allKnown = [...demoWaitingPets(), ...loadLocalRescuePets()];
    const pet = allKnown.find((p) => p.id === parsed.value.waitingPetId);
    if (pet) {
      rescueName = pet.rescueName;
      goalCents = pet.goalCents || goalCentsForDaily(pet.dailyCostCents);
      fundedBefore = localFundedByPet().get(pet.id) ?? 0;
      if (parsed.value.kind === "donation") {
        const remaining = Math.max(0, goalCents - fundedBefore);
        if (remaining <= 0) {
          return { ok: false, error: "This pet's 30-day care goal is already funded. Choose another waiting pet." };
        }
        effectiveAmount = Math.min(parsed.value.amountCents ?? 0, remaining);
      }
    }
  }

  const duplicate = rows.some(
    (row) =>
      row.kind === parsed.value.kind &&
      row.petName === parsed.value.petName &&
      (row.waitingPetId ?? "") === (parsed.value.waitingPetId ?? "") &&
      (row.amountCents ?? -1) === (effectiveAmount ?? -1) &&
      row.createdAt > since,
  );
  const flags = heuristicFlags({
    honeypot: parsed.value.honeypot,
    issuedAt,
    now,
    duplicate,
  });
  const id = crypto.randomUUID();
  rows.push({
    id,
    kind: parsed.value.kind,
    createdAt: now,
    amountCents: effectiveAmount,
    rescueName,
    petName: parsed.value.petName,
    displayName: parsed.value.displayName,
    story: parsed.value.story,
    flagged: flags.flagged,
    reasons: flags.reasons,
    appeal: parsed.value.appeal,
    p30: parsed.value.p30,
    waitBand: parsed.value.waitBand,
    photoJpeg: parsed.value.photoJpeg,
    waitingPetId: parsed.value.waitingPetId,
    idempotencyKey: idempotencyKey || null,
  });
  try {
    storeRows(rows);
  } catch {
    return { ok: false, error: "This browser could not store the simulated record." };
  }
  const fundedAfter =
    goalCents !== null && parsed.value.kind === "donation" && !flags.flagged
      ? fundedBefore + (effectiveAmount ?? 0)
      : fundedBefore;
  const result = {
    ok: true as const,
    id,
    held: flags.flagged,
    reasons: flags.reasons,
    rescueName,
    path: parsed.value.kind === "card" ? `/c/${id}` : null,
    waitingPetId: parsed.value.waitingPetId,
    amountCents: effectiveAmount,
    goalCents,
    fundedCents: goalCents !== null ? fundedAfter : null,
    remainingCents: goalCents !== null ? Math.max(0, goalCents - fundedAfter) : null,
  };
  return result;
}

export function localCard(id: string): BrowserRow | null {
  return loadRows().find((row) => row.id === id && row.kind === "card") ?? null;
}

export function localWaitingPetById(id: string): WaitingPet | null {
  const funded = localFundedByPet();
  const all = [...demoWaitingPets(), ...loadLocalRescuePets()];
  const pet = all.find((p) => p.id === id);
  if (!pet) return null;
  return { ...pet, fundedCents: funded.get(pet.id) ?? 0 };
}

export function localImpact(): ImpactBody {
  const rescues = new Map<string, ImpactBody["rescues"][number]>();
  let flagged = 0;
  for (const row of loadRows()) {
    if (row.flagged) {
      flagged += 1;
      continue;
    }
    const bucket = rescues.get(row.rescueName) ?? {
      rescue: row.rescueName,
      monthlyCents: 0,
      pledgeCount: 0,
      donationCents: 0,
      donationCount: 0,
      cards: 0,
    };
    if (row.kind === "pledge") {
      bucket.monthlyCents += row.amountCents ?? 0;
      bucket.pledgeCount += 1;
    } else if (row.kind === "donation") {
      bucket.donationCents += row.amountCents ?? 0;
      bucket.donationCount += 1;
    } else if (row.kind === "card") bucket.cards += 1;
    rescues.set(row.rescueName, bucket);
  }
  let monthlyCents = 0;
  let pledgeCount = 0;
  let donationCents = 0;
  let donationCount = 0;
  let cards = 0;
  for (const row of rescues.values()) {
    monthlyCents += row.monthlyCents;
    pledgeCount += row.pledgeCount;
    donationCents += row.donationCents;
    donationCount += row.donationCount;
    cards += row.cards;
  }
  return { simulated: true, local: true, monthlyCents, pledgeCount, donationCents, donationCount, cards, flagged, rescues: [...rescues.values()] };
}

export async function loadImpact(): Promise<ImpactBody> {
  try {
    const response = await fetch("/api/impact");
    if (!response.ok) throw new Error("no ledger");
    const data = (await response.json()) as ImpactBody;
    if (typeof data.pledgeCount !== "number" || !Array.isArray(data.rescues)) throw new Error("no ledger");
    return { ...data, simulated: true, local: false };
  } catch {
    return localImpact();
  }
}

export async function loadWaitingPets(): Promise<{ pets: WaitingPet[]; local: boolean; error?: string }> {
  const localPets = loadLocalRescuePets();
  const localFunded = localFundedByPet();
  const specById = new Map(DEMO_WAITING_PET_SPECS.map((s) => [s.id, s]));

  try {
    const response = await fetch("/api/waiting-pets");
    if (!response.ok) throw new Error(`Could not load waiting pets (HTTP ${response.status}).`);
    const data = (await response.json()) as { pets?: WaitingPet[] };
    if (!Array.isArray(data.pets)) throw new Error("Invalid waiting pets response.");
    const serverPets: WaitingPet[] = data.pets.map((p) => {
      const spec = specById.get(p.id);
      return {
        ...p,
        reasons: spec ? explainWaitingPet(spec.listing, false) : p.reasons ?? [],
      };
    });
    const mergedLocal = localPets.map((p) => ({
      ...p,
      fundedCents: localFunded.get(p.id) ?? p.fundedCents ?? 0,
    }));
    return { pets: [...serverPets, ...mergedLocal], local: false };
  } catch (err) {
    const fallback = demoWaitingPets().map((p) => ({
      ...p,
      fundedCents: localFunded.get(p.id) ?? 0,
    }));
    const mergedLocal = localPets.map((p) => ({
      ...p,
      fundedCents: localFunded.get(p.id) ?? p.fundedCents ?? 0,
    }));
    return {
      pets: [...fallback, ...mergedLocal],
      local: true,
      error: err instanceof Error ? err.message : "Network error while loading waiting pets.",
    };
  }
}
