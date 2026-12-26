import { rescueName, type RescueId } from "./codes.ts";

export const PLEDGE_CENTS = [100, 300, 500] as const;
export const MIN_DONATION_CENTS = 100;
export const MAX_DONATION_CENTS = 10000;
export const MAX_PHOTO_CHARS = 550_000;
export const WRITE_LIMIT = 10;
export const WRITE_WINDOW_MS = 10 * 60 * 1000;
export const FAST_MS = 2000;

export type LedgerKind = "pledge" | "donation" | "card";

export type WriteBody = {
  kind?: unknown;
  amountCents?: unknown;
  rescueId?: unknown;
  petName?: unknown;
  displayName?: unknown;
  story?: unknown;
  appeal?: unknown;
  p30?: unknown;
  waitBand?: unknown;
  photoJpeg?: unknown;
  waitingPetId?: unknown;
  turnstileToken?: unknown;
  formToken?: unknown;
  honeypot?: unknown;
  cadence?: unknown;
};

export type CleanWrite = {
  kind: LedgerKind;
  amountCents: number | null;
  cadence: "monthly" | "once" | null;
  rescueId: RescueId;
  rescueName: string;
  petName: string;
  displayName: string;
  story: string;
  appeal: number | null;
  p30: number | null;
  waitBand: string;
  photoJpeg: string | null;
  waitingPetId: string | null;
  turnstileToken: string;
  formToken: string;
  honeypot: string;
};

export type FlagSet = {
  flagged: boolean;
  reasons: string[];
};

function text(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max);
}

function num(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return value;
}

export function parseWrite(body: WriteBody): { ok: true; value: CleanWrite } | { ok: false; error: string } {
  const kind = body.kind;
  if (kind !== "pledge" && kind !== "donation" && kind !== "card") {
    return { ok: false, error: "Unknown record type." };
  }
  const rescueId = text(body.rescueId, 40);
  const named = rescueName(rescueId);
  if (!named) return { ok: false, error: "Choose one of the demo rescues." };
  const petName = text(body.petName, 40);
  if (!petName) return { ok: false, error: "Add the pet's name." };
  const turnstileToken = text(body.turnstileToken, 2048);
  const formToken = text(body.formToken, 80);
  if (!turnstileToken || !formToken) return { ok: false, error: "The bot check did not finish. Wait for it and try again." };

  const rawWaitingId = text(body.waitingPetId, 60);
  const waitingPetId = rawWaitingId && /^[a-z0-9_-]+$/i.test(rawWaitingId) ? rawWaitingId : null;

  let amountCents: number | null = null;
  let cadence: "monthly" | "once" | null = null;
  if (kind === "pledge") {
    const amount = num(body.amountCents);
    if (amount === null || !PLEDGE_CENTS.includes(amount as (typeof PLEDGE_CENTS)[number])) {
      return { ok: false, error: "Choose $1, $3, or $5 per month." };
    }
    amountCents = amount;
    cadence = "monthly";
  } else if (kind === "donation") {
    const amount = num(body.amountCents);
    if (amount === null || amount < MIN_DONATION_CENTS || amount > MAX_DONATION_CENTS) {
      return { ok: false, error: "Enter a simulated amount from $1 to $100." };
    }
    amountCents = Math.round(amount);
    cadence = "once";
  }

  let photoJpeg: string | null = null;
  let story = text(body.story, 280);
  let appeal = num(body.appeal);
  let p30 = num(body.p30);
  let waitBand = text(body.waitBand, 80);
  if (kind === "card") {
    const photo = typeof body.photoJpeg === "string" ? body.photoJpeg : "";
    if (!/^data:image\/jpeg;base64,[a-z0-9+/]+=*$/i.test(photo) || photo.length > MAX_PHOTO_CHARS) {
      return { ok: false, error: "The card photo must be a small JPEG." };
    }
    photoJpeg = photo;
    if (!story) story = "Looking for a home.";
    if (appeal !== null) appeal = Math.min(100, Math.max(0, appeal));
    if (p30 !== null) p30 = Math.min(1, Math.max(0, p30));
  } else {
    appeal = null;
    p30 = null;
    waitBand = "";
    story = "";
  }

  return {
    ok: true,
    value: {
      kind,
      amountCents,
      cadence,
      rescueId: rescueId as RescueId,
      rescueName: named,
      petName,
      displayName: text(body.displayName, 40) || "Anonymous",
      story,
      appeal,
      p30,
      waitBand,
      photoJpeg,
      waitingPetId,
      turnstileToken,
      formToken,
      honeypot: typeof body.honeypot === "string" ? body.honeypot : "",
    },
  };
}

export function heuristicFlags(input: {
  honeypot: string;
  issuedAt: number | null;
  now: number;
  duplicate: boolean;
}): FlagSet {
  const reasons: string[] = [];
  if (input.honeypot.trim()) reasons.push("honeypot");
  if (input.issuedAt === null) reasons.push("missing-token");
  else if (input.now - input.issuedAt < FAST_MS) reasons.push("too-fast");
  else if (input.issuedAt > input.now + 60_000 || input.now - input.issuedAt > 24 * 60 * 60 * 1000) {
    reasons.push("stale-token");
  }
  if (input.duplicate) reasons.push("duplicate");
  return { flagged: reasons.length > 0, reasons };
}
