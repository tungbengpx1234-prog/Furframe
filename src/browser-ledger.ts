import { heuristicFlags, parseWrite, WRITE_LIMIT, WRITE_WINDOW_MS, type WriteBody } from "../shared/ledger";

const KEY = "furframe-browser-ledger";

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

export function saveBrowserWrite(body: WriteBody, issuedAt: number): { ok: true; id: string; held: boolean; reasons: string[]; rescueName: string; path: string | null } | { ok: false; error: string } {
  const parsed = parseWrite(body);
  if (!parsed.ok) return parsed;
  const rows = loadRows();
  const now = Date.now();
  const since = now - WRITE_WINDOW_MS;
  if (rows.filter((row) => row.createdAt > since).length >= WRITE_LIMIT) {
    return { ok: false, error: "Too many saves from this browser. Wait a few minutes." };
  }
  const duplicate = rows.some(
    (row) =>
      row.kind === parsed.value.kind &&
      row.petName === parsed.value.petName &&
      (row.amountCents ?? -1) === (parsed.value.amountCents ?? -1) &&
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
    amountCents: parsed.value.amountCents,
    rescueName: parsed.value.rescueName,
    petName: parsed.value.petName,
    displayName: parsed.value.displayName,
    story: parsed.value.story,
    flagged: flags.flagged,
    reasons: flags.reasons,
    appeal: parsed.value.appeal,
    p30: parsed.value.p30,
    waitBand: parsed.value.waitBand,
    photoJpeg: parsed.value.photoJpeg,
  });
  try {
    storeRows(rows);
  } catch {
    return { ok: false, error: "This browser could not store the simulated record." };
  }
  return {
    ok: true,
    id,
    held: flags.flagged,
    reasons: flags.reasons,
    rescueName: parsed.value.rescueName,
    path: parsed.value.kind === "card" ? `/c/${id}` : null,
  };
}

export function localCard(id: string): BrowserRow | null {
  return loadRows().find((row) => row.id === id && row.kind === "card") ?? null;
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
