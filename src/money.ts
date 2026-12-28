import { saveBrowserWrite } from "./browser-ledger";
import { RESCUES } from "../shared/codes";
import { LOCAL_BOT_TOKEN } from "../shared/bot";
import { FAST_MS, type WriteBody } from "../shared/ledger";
import { h, money } from "./dom";
import { jpegDataUrl } from "./ml/images";

type Config = { turnstileSiteKey: string; testWidget: boolean; simulated: boolean; botCheck?: "turnstile" | "local" };
type SubmitResult = {
  ok?: boolean;
  id?: string;
  path?: string | null;
  held?: boolean;
  reasons?: string[];
  rescueName?: string;
  error?: string;
};

let configPromise: Promise<Config> | null = null;
let browserLedger = false;
let scriptPromise: Promise<void> | null = null;
const widgets: string[] = [];

export function clearMoneyWidgets() {
  const turnstile = window.turnstile;
  if (!turnstile) return;
  for (const id of widgets) {
    try {
      turnstile.remove(id);
    } catch {
      /* the node is already gone */
    }
  }
  widgets.length = 0;
}

declare global {
  interface Window {
    turnstile?: {
      render: (
        el: HTMLElement,
        opts: {
          sitekey: string;
          callback: (token: string) => void;
          "error-callback"?: () => void;
          appearance?: "always" | "execute" | "interaction-only";
        },
      ) => string;
      remove: (id: string) => void;
    };
  }
}

function loadConfig(): Promise<Config> {
  configPromise ??= fetch("/api/config")
    .then(async (res) => {
      if (!res.ok) throw new Error("Could not load the form config.");
      const data = (await res.json()) as Config;
      if (!data || (data.botCheck !== "local" && data.botCheck !== "turnstile" && !data.turnstileSiteKey)) {
        throw new Error("Could not load the form config.");
      }
      return data;
    })
    .catch(() => {
      browserLedger = true;
      return { turnstileSiteKey: "", testWidget: false, simulated: true, botCheck: "local" as const };
    });
  return configPromise;
}

function loadScript(): Promise<void> {
  scriptPromise ??= new Promise((resolve, reject) => {
    if (window.turnstile) {
      resolve();
      return;
    }
    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("Cloudflare Turnstile did not load."));
    document.head.append(script);
  });
  return scriptPromise;
}

export async function mountMoneyForm(
  host: HTMLElement,
  options: {
    kind: "pledge" | "donation" | "card";
    petName: () => string;
    story?: () => string;
    appeal?: () => number | null;
    p30?: () => number | null;
    waitBand?: () => string;
    photoJpeg?: () => Promise<string | null>;
  },
): Promise<void> {
  host.replaceChildren(h("p", { class: "hint" }, "Loading the bot check…"));
  let config: Config;
  const localCheck = () => config.botCheck === "local";
  try {
    config = await loadConfig();
    if (!localCheck()) await loadScript();
  } catch (error) {
    host.replaceChildren(h("p", { class: "warning", role: "alert" }, error instanceof Error ? error.message : "The form could not start."));
    return;
  }
  if (!localCheck() && (!config.turnstileSiteKey || !window.turnstile)) {
    host.replaceChildren(
      h(
        "p",
        { class: "warning", role: "alert" },
        "The bot check is not configured on this server yet, so this form cannot save.",
      ),
    );
    return;
  }

  const tokenBox = { turnstile: "", form: "", widget: "" };
  const openedAt = Date.now();
  const status = h("p", { class: "form-status", role: "status", "aria-live": "polite" });
  const rescue = h("select", { id: `rescue-${options.kind}` }) as HTMLSelectElement;
  for (const item of RESCUES) {
    const option = document.createElement("option");
    option.value = item.id;
    option.textContent = item.name;
    rescue.append(option);
  }
  const name = h("input", { id: `who-${options.kind}`, type: "text", maxlength: "40", autocomplete: "name" }) as HTMLInputElement;
  name.placeholder = "Optional";
  const honeypot = h("input", { type: "text", tabindex: "-1", autocomplete: "off" }) as HTMLInputElement;
  const honeypotWrap = h("label", { class: "hp" }, "Website", honeypot);
  const widget = h("div", { class: "turnstile" });
  const human = h("input", { type: "checkbox", id: `human-${options.kind}` }) as HTMLInputElement;
  const humanRow = localCheck()
    ? h(
        "label",
        { class: "choice" },
        human,
        "I am a person submitting a simulated gift. This host has no Turnstile widget, so this box is the bot check.",
      )
    : null;
  const button = h("button", { type: "submit", class: "button" }, labelFor(options.kind)) as HTMLButtonElement;

  let amount: HTMLInputElement | null = null;
  const amountRow = h("div", { class: "choice-row" });
  if (options.kind === "pledge") {
    for (const cents of [100, 300, 500]) {
      const input = h("input", { type: "radio", name: `amt-${options.kind}`, value: String(cents) }) as HTMLInputElement;
      if (cents === 300) input.checked = true;
      amountRow.append(h("label", { class: "choice" }, input, money(cents)));
    }
  } else if (options.kind === "donation") {
    amount = h("input", {
      type: "number",
      min: "1",
      max: "100",
      step: "1",
      value: "3",
      inputmode: "decimal",
    }) as HTMLInputElement;
  }

  const cardFields =
    options.kind === "donation"
      ? h(
          "fieldset",
          { class: "fake-card" },
          h("legend", {}, "Test card, simulated"),
          h("p", { class: "hint" }, "Use 4242 4242 4242 4242, any future date, any CVC. The number stays in this browser. Do not type a real card."),
          h("label", { class: "field" }, "Card number", h("input", { class: "card-number", inputmode: "numeric", autocomplete: "off", placeholder: "4242 4242 4242 4242" })),
          h(
            "div",
            { class: "split" },
            h("label", { class: "field" }, "Expiry", h("input", { autocomplete: "off", placeholder: "12 / 30" })),
            h("label", { class: "field" }, "CVC", h("input", { autocomplete: "off", placeholder: "123" })),
          ),
        )
      : null;

  const form = h(
    "form",
    { class: "stack-form" },
    h("p", { class: "sim-pill" }, "Simulated. No money moves."),
    options.kind === "pledge" ? h("fieldset", {}, h("legend", {}, "Monthly amount"), amountRow) : null,
    options.kind === "donation" ? h("label", { class: "field" }, "Amount in US dollars", amount, h("span", { class: "hint" }, "Suggested $2 to $3. Pay what you want, from $1 to $100.")) : null,
    h("label", { class: "field" }, "Demo rescue", rescue, h("span", { class: "hint" }, "These names are fictional. They are not real shelters.")),
    options.kind === "card" ? null : h("label", { class: "field" }, "Your name on the receipt", name),
    cardFields,
    honeypotWrap,
    localCheck() ? humanRow : widget,
    localCheck()
      ? h(
          "p",
          { class: "hint" },
          browserLedger
            ? "Bot check: the box above. This host has no pledge server, so the simulated ledger stays in this browser."
            : "Bot check: the box above, a short wait, and a limit on repeats. Very fast submits are saved but held out of the public totals.",
        )
      : config.testWidget
        ? h("p", { class: "hint" }, "This browser is using Cloudflare's always-pass test widget.")
        : h("p", { class: "hint" }, "Cloudflare Turnstile checks this submit. Very fast submits are saved but held out of the public totals."),
    button,
    status,
  );

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    status.textContent = "";
    const botToken = localCheck() ? (human.checked ? LOCAL_BOT_TOKEN : "") : tokenBox.turnstile;
    if (!tokenBox.form) {
      status.textContent = "The form is still starting.";
      return;
    }
    if (!botToken) {
      status.textContent = localCheck() ? "Tick the box that says you are a person." : "Wait for the bot check to finish.";
      return;
    }
    if (options.kind === "donation") {
      const cardNumber = (form.querySelector(".card-number") as HTMLInputElement | null)?.value.replace(/\s+/g, "") ?? "";
      if (cardNumber !== "4242424242424242") {
        status.textContent = "This demo only accepts the test number 4242 4242 4242 4242. Do not enter a real card.";
        return;
      }
    }
    button.disabled = true;
    try {
      const payload: Record<string, unknown> = {
        rescueId: rescue.value,
        petName: options.petName(),
        displayName: name.value,
        turnstileToken: botToken,
        formToken: tokenBox.form,
        honeypot: honeypot.value,
      };
      let path = "/api/pledge";
      if (options.kind === "pledge") {
        const picked = form.querySelector<HTMLInputElement>("input[type=radio]:checked");
        payload.amountCents = Number(picked?.value ?? 300);
      } else if (options.kind === "donation") {
        path = "/api/checkout";
        payload.amountCents = Math.round(Number(amount?.value ?? 3) * 100);
      } else {
        path = "/api/cards";
        payload.story = options.story?.() ?? "";
        payload.appeal = options.appeal?.() ?? null;
        payload.p30 = options.p30?.() ?? null;
        payload.waitBand = options.waitBand?.() ?? "";
        payload.photoJpeg = await options.photoJpeg?.();
      }
      let body: SubmitResult;
      if (browserLedger) {
        payload.kind = options.kind === "donation" ? "donation" : options.kind;
        const saved = saveBrowserWrite(payload as WriteBody, openedAt);
        body = saved.ok ? saved : { ok: false, error: saved.error };
      } else {
        const response = await fetch(path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
        body = (await response.json()) as SubmitResult;
        if (!response.ok) body.ok = false;
      }
      if (!body.ok) {
        status.textContent = body.error || "Could not save.";
        return;
      }
      const held = body.held ? " It was held out of the public totals for review." : " It counts on the impact page.";
      if (options.kind === "card" && body.path) {
        status.textContent = `Share link saved.${held}`;
        const link = h("a", { href: body.path }, body.path);
        status.append(" ", link);
      } else {
        status.textContent = `Simulated receipt for ${body.rescueName || "the demo rescue"}. Nothing was charged.${held}`;
      }
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : "Could not save.";
    } finally {
      button.disabled = false;
    }
  });

  host.replaceChildren(form);
  if (browserLedger) {
    tokenBox.form = "browser-local";
    return;
  }
  try {
    const issued = await fetch("/api/form-token").then((res) => res.json() as Promise<{ id?: string; error?: string }>);
    if (!issued.id) throw new Error(issued.error || "Could not start the form.");
    tokenBox.form = issued.id;
    if (!localCheck() && window.turnstile) {
      widgets.push(
        window.turnstile.render(widget, {
          sitekey: config.turnstileSiteKey,
          callback: (token) => {
            tokenBox.turnstile = token;
          },
          "error-callback": () => {
            status.textContent = "The bot check failed to run.";
          },
        }),
      );
    }
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : "The bot check did not start.";
  }
}

function labelFor(kind: "pledge" | "donation" | "card"): string {
  if (kind === "pledge") return "Record simulated pledge";
  if (kind === "donation") return "Record simulated donation";
  return "Publish share link";
}


import { donationPresetLabel, formatDaysForAmount, formatMoney, type WaitingPet } from "../shared/fundraising";

export const GIFT_ERROR = "We could not record your demo gift. Nothing was charged. Try again.";
export const CARD_PUBLISH_ERROR = "Your demo gift was recorded. We could not publish the share card.";
export const GIFT_UNKNOWN = "We are not sure your demo gift was recorded.";

export type FrozenCardRecord = {
  action: "gift" | "skip"; waitingPet: WaitingPet; ownerPetName: string; bitmap: ImageBitmap;
  waitBand: string; amountCents: number; contributorName: string; idempotencyKey: string;
  appeal: number | null; p30: number | null; storyWithGift: string; storyWithoutGift: string;
  openedAt: number; honeypot: string; botToken: string;
};
export type FundraisingSubmitUpdate = {
  waitingPetId: string; amountCents: number; goalCents: number; fundedCents: number; remainingCents: number;
  held: boolean; reasons: string[]; cardPath: string | null; receiptText: string; record: FrozenCardRecord;
};
export type CardSnapshot = {
  ownerPetName: string; appeal: number | null; p30: number | null; waitBand: string;
  bitmap: ImageBitmap | null; waitingPet: WaitingPet | null; storyWithGift: string; storyWithoutGift: string;
};
type SendOk = {
  ok: true; held: boolean; reasons: string[]; cardPath: string | null;
  amountCents: number; goalCents: number; fundedCents: number; remainingCents: number; receiptText: string;
};
type SendFail = { ok: false; reason: "not-recorded" | "unknown" };
type CheckoutBody = SubmitResult & { amountCents?: number | null; goalCents?: number | null; fundedCents?: number | null; remainingCents?: number | null };

async function fetchFormToken(): Promise<string> {
  if (browserLedger) return "browser-local";
  const res = await fetch("/api/form-token");
  if (!res.ok) throw new Error(GIFT_ERROR);
  const data = (await res.json()) as { id?: string; issuedAt?: number };
  if (!data.id) throw new Error(GIFT_ERROR);
  // The server holds writes whose form token is younger than FAST_MS.
  const issuedAt = typeof data.issuedAt === "number" ? data.issuedAt : Date.now();
  const wait = FAST_MS - (Date.now() - issuedAt);
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait + 50));
  return data.id;
}

async function postWrite(path: string, payload: Record<string, unknown>, openedAt: number, local: boolean): Promise<SubmitResult & { amountCents?: number | null; goalCents?: number | null; fundedCents?: number | null; remainingCents?: number | null }> {
  if (local) {
    const saved = saveBrowserWrite(payload as WriteBody, openedAt);
    return saved.ok ? saved : { ok: false, error: saved.error };
  }
  const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
  const body = (await response.json()) as SubmitResult;
  if (!response.ok) body.ok = false;
  return body;
}

/**
 * Posts the checkout. A definite rejection (the server answered with an error) is "not-recorded".
 * A network failure, an unreadable answer, or a 5xx leaves it unknown whether the gift was recorded.
 */
async function postCheckout(
  payload: Record<string, unknown>,
  openedAt: number,
  local: boolean,
): Promise<{ state: "recorded"; body: CheckoutBody } | { state: "not-recorded" } | { state: "unknown" }> {
  if (local) {
    try {
      const saved = saveBrowserWrite(payload as WriteBody, openedAt);
      return saved.ok ? { state: "recorded", body: saved } : { state: "not-recorded" };
    } catch {
      return { state: "unknown" };
    }
  }
  let response: Response;
  try {
    response = await fetch("/api/checkout", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
  } catch {
    return { state: "unknown" };
  }
  let body: CheckoutBody;
  try {
    body = (await response.json()) as CheckoutBody;
  } catch {
    return { state: response.status >= 400 && response.status < 500 ? "not-recorded" : "unknown" };
  }
  if (response.status >= 500) return { state: "unknown" };
  if (!response.ok || !body || !body.ok) return { state: "not-recorded" };
  return { state: "recorded", body };
}

/** Sends one frozen card action. Reads only `record`; never touches the DOM or page state. */
export async function sendFrozenCardRecord(record: FrozenCardRecord): Promise<SendOk | SendFail> {
  const pet = record.waitingPet;
  const photoJpeg = await jpegDataUrl(record.bitmap);
  if (!photoJpeg) return { ok: false, reason: "not-recorded" };
  const local = browserLedger || Boolean(pet.isLocal);
  const botToken = record.botToken || LOCAL_BOT_TOKEN;
  const cardBase = {
    kind: "card",
    rescueId: pet.rescueId,
    petName: record.ownerPetName,
    displayName: record.contributorName,
    appeal: record.appeal,
    p30: record.p30,
    waitBand: record.waitBand,
    photoJpeg,
    turnstileToken: botToken,
    honeypot: record.honeypot,
  };

  if (record.action === "skip") {
    const saved = await postWrite("/api/cards", { ...cardBase, story: record.storyWithoutGift, waitingPetId: pet.id, formToken: local ? "browser-local" : await fetchFormToken() }, record.openedAt, local);
    if (!saved.ok || !saved.path) return { ok: false, reason: "not-recorded" };
    return { ok: true, held: Boolean(saved.held), reasons: saved.reasons ?? [], cardPath: saved.path, amountCents: 0, goalCents: pet.goalCents, fundedCents: pet.fundedCents, remainingCents: Math.max(0, pet.goalCents - pet.fundedCents), receiptText: "Free share card saved (no donation recorded)." };
  }

  let checkoutToken: string;
  try {
    // Nothing has been sent to checkout yet, so a failure here means nothing was recorded.
    checkoutToken = local ? "browser-local" : await fetchFormToken();
  } catch {
    return { ok: false, reason: "not-recorded" };
  }
  const checkout = await postCheckout(
    {
      kind: "donation",
      amountCents: record.amountCents,
      rescueId: pet.rescueId,
      petName: record.ownerPetName,
      displayName: record.contributorName,
      waitingPetId: pet.id,
      turnstileToken: botToken,
      formToken: checkoutToken,
      honeypot: record.honeypot,
      idempotencyKey: record.idempotencyKey,
    },
    record.openedAt,
    local,
  );
  if (checkout.state !== "recorded") return { ok: false, reason: checkout.state };
  const body = checkout.body;

  const held = Boolean(body.held);
  const cardPath = await publishFrozenCard(record, held);
  const heldNote = held ? " It was held out of the totals (duplicate or too fast)." : ` ${record.ownerPetName} is helping feed ${pet.name}.`;
  return {
    ok: true,
    held,
    reasons: body.reasons ?? [],
    cardPath,
    amountCents: body.amountCents ?? record.amountCents,
    goalCents: body.goalCents ?? pet.goalCents,
    fundedCents: body.fundedCents ?? (held ? pet.fundedCents : pet.fundedCents + record.amountCents),
    remainingCents: body.remainingCents ?? Math.max(0, pet.goalCents - pet.fundedCents - (held ? 0 : record.amountCents)),
    receiptText: `Simulated receipt recorded. No money moved.${heldNote}`,
  };
}

/**
 * Publishes the share card for a gift. Never throws: any failure returns null so the caller
 * can still show the receipt for the gift that was already recorded.
 */
export async function publishFrozenCard(record: FrozenCardRecord, held: boolean): Promise<string | null> {
  try {
    const pet = record.waitingPet;
    const photoJpeg = await jpegDataUrl(record.bitmap);
    if (!photoJpeg) return null;
    const local = browserLedger || Boolean(pet.isLocal);
    const published = await postWrite(
      "/api/cards",
      {
        kind: "card",
        rescueId: pet.rescueId,
        petName: record.ownerPetName,
        displayName: record.contributorName,
        appeal: record.appeal,
        p30: record.p30,
        waitBand: record.waitBand,
        photoJpeg,
        turnstileToken: record.botToken || LOCAL_BOT_TOKEN,
        honeypot: record.honeypot,
        story: held ? record.storyWithoutGift : record.storyWithGift,
        waitingPetId: pet.id,
        formToken: local ? "browser-local" : await fetchFormToken(),
      },
      record.openedAt,
      local,
    );
    return published.ok && published.path ? published.path : null;
  } catch {
    return null;
  }
}

export async function mountFundraisingForm(
  host: HTMLElement,
  options: {
    waitingPet: WaitingPet;
    snapshot: () => CardSnapshot;
    onFunded: (update: FundraisingSubmitUpdate) => void;
    onSkip: (update: { cardPath: string | null; record: FrozenCardRecord; receiptText: string }) => void;
    restore?: { amountCents: number; contributorName: string; error: string; openedAt: number };
  },
): Promise<void> {
  host.replaceChildren(h("p", { class: "hint" }, "Loading the simulated support form…"));
  let config: Config;
  const localCheck = () => config.botCheck === "local";
  try {
    config = await loadConfig();
    if (!localCheck()) await loadScript();
  } catch (error) {
    const retryBtn = h("button", { type: "button", class: "button button-quiet", id: "fund-retry" }, "Try again");
    retryBtn.addEventListener("click", () => {
      configPromise = null;
      void mountFundraisingForm(host, options);
    });
    host.replaceChildren(
      h("p", { class: "warning", role: "alert" }, error instanceof Error ? error.message : "Could not load the form."),
      retryBtn,
    );
    return;
  }

  const pet = options.waitingPet;
  const tokenBox = { turnstile: "" };
  const openedAt = options.restore?.openedAt ?? Date.now();
  const status = h("p", { id: "fund-status", class: "form-status", role: "status", "aria-live": "polite" });
  if (options.restore?.error) status.textContent = options.restore.error;

  // Amount presets: $3 · 6 days, $5 · 10 days, $15 · a full month at the $0.50/day default, plus Other.
  const presetValues: { value: string; cents: number | null; label: string }[] = [300, 500, 1500].map((cents) => ({
    value: String(cents),
    cents,
    label: donationPresetLabel(cents, pet.dailyCostCents),
  }));
  presetValues.push({ value: "other", cents: null, label: "Other" });

  const customInput = h("input", { id: "fund-custom-amount", type: "number", min: "1", max: "100", step: "1", value: "15", inputmode: "decimal", "aria-label": "Other simulated amount in US dollars", disabled: "true" }) as HTMLInputElement;

  const daysNote = h("p", { id: "fund-days-note", class: "hint" });

  const selectedAmountCents = (): number => {
    const picked = form.querySelector<HTMLInputElement>("input[name='fund-amt']:checked")?.value ?? "300";
    if (picked === "other") {
      const dollars = Number(customInput.value);
      return Number.isFinite(dollars) && dollars > 0 ? Math.round(dollars * 100) : 0;
    }
    return Number(picked) || 300;
  };

  const updateDaysNote = () => {
    const cents = selectedAmountCents();
    const isOther = form.querySelector<HTMLInputElement>("input[name='fund-amt']:checked")?.value === "other";
    customInput.disabled = !isOther;
    const otherWrap = form.querySelector<HTMLElement>(".fund-other-wrap");
    if (otherWrap) otherWrap.hidden = !isOther;
    if (cents <= 0) {
      daysNote.textContent = "Enter a simulated amount from $1 to $100.";
      return;
    }
    const days = formatDaysForAmount(cents, pet.dailyCostCents);
    daysNote.textContent = `${formatMoney(cents)} covers ${days} of care for ${pet.name} (${formatMoney(pet.dailyCostCents)}/day, demo assumption). Simulated.`;
  };

  const presetRow = h("div", { class: "choice-row" });
  presetValues.forEach((item, idx) => {
    const input = h("input", { type: "radio", name: "fund-amt", value: item.value }) as HTMLInputElement;
    if (idx === 0) input.checked = true;
    input.addEventListener("change", updateDaysNote);
    presetRow.append(h("label", { class: "choice" }, input, item.label));
  });
  customInput.addEventListener("input", updateDaysNote);

  const nameInput = h("input", { id: "fund-who", type: "text", maxlength: "40", autocomplete: "name", placeholder: "Optional" }) as HTMLInputElement;
  const honeypot = h("input", { type: "text", tabindex: "-1", autocomplete: "off" }) as HTMLInputElement;
  const honeypotWrap = h("label", { class: "hp" }, "Website", honeypot);
  const widget = h("div", { class: "turnstile" });
  const human = h("input", { type: "checkbox", id: "fund-human" }) as HTMLInputElement;
  const humanRow = localCheck() ? h("label", { class: "choice" }, human, "I am a person submitting a simulated gift. (Demo bot check.)") : null;

  const submitBtn = h("button", { type: "submit", class: "button", id: "fund-submit" }, `Help feed ${pet.name} (demo)`) as HTMLButtonElement;
  const skipBtn = h("button", { type: "button", class: "button button-quiet", id: "fund-skip" }, "Skip and get my card") as HTMLButtonElement;

  const form = h(
    "form",
    { class: "stack-form fund-form", id: "fundraising-form" },
    h("p", { class: "sim-pill" }, "Simulated. No money moves."),
    h(
      "fieldset",
      {},
      h("legend", {}, `Support ${pet.name}'s 30-day care (simulated)`),
      presetRow,
      h("label", { class: "field fund-other-wrap", hidden: "true" }, "Other amount (US dollars)", customInput),
      daysNote,
    ),
    h("label", { class: "field" }, "Your name on the receipt (optional)", nameInput),
    honeypotWrap,
    localCheck() ? humanRow : widget,
    h("p", { class: "demo-payment-note", id: "demo-payment-note" }, h("strong", {}, "Demo payment. No card needed. No money moves.")),
    h("div", { class: "actions" }, submitBtn, skipBtn),
    status,
  );

  const restoreForm = (amountCents: number, contributorName: string) => {
    void mountFundraisingForm(host, {
      ...options,
      restore: { amountCents, contributorName, error: GIFT_ERROR, openedAt },
    });
  };

  const freezeRecord = (action: "gift" | "skip"): FrozenCardRecord | null => {
    const snap = options.snapshot();
    const waitingPet = snap.waitingPet ?? pet;
    if (!snap.bitmap) {
      status.textContent = "The card photo is not ready yet.";
      return null;
    }
    const amountCents = action === "gift" ? selectedAmountCents() : 0;
    return Object.freeze({
      action,
      waitingPet: Object.freeze({ ...waitingPet }),
      ownerPetName: snap.ownerPetName,
      bitmap: snap.bitmap,
      waitBand: snap.waitBand,
      amountCents,
      contributorName: nameInput.value,
      idempotencyKey: crypto.randomUUID(),
      appeal: snap.appeal,
      p30: snap.p30,
      storyWithGift: snap.storyWithGift,
      storyWithoutGift: snap.storyWithoutGift,
      openedAt,
      honeypot: honeypot.value,
      botToken: localCheck() ? (human.checked || action === "skip" ? LOCAL_BOT_TOKEN : "") : tokenBox.turnstile,
    });
  };

  const showSending = (record: FrozenCardRecord) => {
    const line =
      record.action === "gift"
        ? `Sending ${formatMoney(record.amountCents)} to feed ${record.waitingPet.name}… (demo)`
        : `Publishing your card for ${record.waitingPet.name}… (demo)`;
    host.replaceChildren(h("p", { id: "fund-sending", class: "form-status", role: "status", "aria-live": "polite" }, line));
  };

  const fundedUpdate = (record: FrozenCardRecord, result: SendOk): FundraisingSubmitUpdate => ({
    waitingPetId: record.waitingPet.id,
    amountCents: result.amountCents,
    goalCents: result.goalCents,
    fundedCents: result.fundedCents,
    remainingCents: result.remainingCents,
    held: result.held,
    reasons: result.reasons,
    cardPath: result.cardPath,
    receiptText: result.receiptText,
    record,
  });

  const showReceipt = (record: FrozenCardRecord, result: SendOk) => {
    if (result.cardPath) {
      const receipt = h("p", { id: "fund-status", class: "form-status", role: "status", "aria-live": "polite" }, result.receiptText);
      receipt.append(" ", h("a", { href: result.cardPath, id: "fund-share-link" }, "Open shared card"));
      host.replaceChildren(receipt);
      return;
    }
    // The gift is recorded; only the share card is missing. The retry publishes the card and nothing else.
    const receipt = h("p", { id: "fund-status", class: "form-status", role: "status", "aria-live": "polite" }, CARD_PUBLISH_ERROR);
    const retry = h("button", { type: "button", class: "button button-quiet", id: "fund-retry-card" }, "Try publishing again") as HTMLButtonElement;
    retry.addEventListener("click", async () => {
      retry.disabled = true;
      receipt.textContent = "Publishing your share card… (demo)";
      const cardPath = await publishFrozenCard(record, result.held);
      if (cardPath) {
        showReceipt(record, { ...result, cardPath });
        return;
      }
      receipt.textContent = CARD_PUBLISH_ERROR;
      retry.disabled = false;
    });
    host.replaceChildren(receipt, h("div", { class: "actions" }, retry));
  };

  const finishGift = async (record: FrozenCardRecord) => {
    let result: SendOk | SendFail;
    try {
      result = await sendFrozenCardRecord(record);
    } catch {
      // sendFrozenCardRecord only throws before checkout is answered, for example when the photo cannot be read.
      restoreForm(record.amountCents, record.contributorName);
      return;
    }
    if (!result.ok) {
      if (result.reason === "unknown") {
        host.replaceChildren(h("p", { id: "fund-status", class: "form-status", role: "status", "aria-live": "polite" }, GIFT_UNKNOWN));
        return;
      }
      restoreForm(record.amountCents, record.contributorName);
      return;
    }
    showReceipt(record, result);
    options.onFunded(fundedUpdate(record, result));
  };

  const finishSkip = async (record: FrozenCardRecord, restoreAmountCents: number) => {
    try {
      const result = await sendFrozenCardRecord(record);
      if (!result.ok || !result.cardPath) {
        restoreForm(restoreAmountCents, record.contributorName);
        return;
      }
      host.replaceChildren(
        h(
          "div",
          { class: "delta", id: "skip-confirmation", role: "status" },
          "Free share card saved (no donation recorded). ",
          h("a", { href: result.cardPath, id: "free-share-link" }, "Open shared card"),
        ),
      );
      options.onSkip({ cardPath: result.cardPath, record, receiptText: result.receiptText });
    } catch {
      restoreForm(restoreAmountCents, record.contributorName);
    }
  };

  let submitting = false;

  skipBtn.addEventListener("click", () => {
    if (submitting) return;
    const restoreAmountCents = selectedAmountCents();
    const record = freezeRecord("skip");
    if (!record) return;
    submitting = true;
    submitBtn.disabled = true;
    skipBtn.disabled = true;
    showSending(record);
    void finishSkip(record, restoreAmountCents);
  });

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (submitting) return;
    status.textContent = "";
    const botToken = localCheck() ? (human.checked ? LOCAL_BOT_TOKEN : "") : tokenBox.turnstile;
    if (!botToken) {
      status.textContent = localCheck() ? "Tick the box that says you are a person." : "Wait for the bot check to finish.";
      return;
    }
    const amountCents = selectedAmountCents();
    if (amountCents < 100 || amountCents > 10000) {
      status.textContent = "Enter a simulated amount from $1 to $100.";
      return;
    }
    const record = freezeRecord("gift");
    if (!record) return;
    submitting = true;
    submitBtn.disabled = true;
    skipBtn.disabled = true;
    showSending(record);
    void finishGift(record);
  });

  if (options.restore) {
    nameInput.value = options.restore.contributorName;
    const preset = presetValues.find((item) => item.cents === options.restore!.amountCents);
    const radios = presetRow.querySelectorAll<HTMLInputElement>("input[name='fund-amt']");
    if (preset) {
      for (const radio of radios) radio.checked = radio.value === String(options.restore.amountCents);
    } else {
      for (const radio of radios) radio.checked = radio.value === "other";
      customInput.disabled = false;
      customInput.value = String(options.restore.amountCents / 100);
    }
  }

  updateDaysNote();
  host.replaceChildren(form);
  if (!localCheck() && window.turnstile && config.turnstileSiteKey) {
    widgets.push(
      window.turnstile.render(widget, {
        sitekey: config.turnstileSiteKey,
        callback: (token) => {
          tokenBox.turnstile = token;
        },
        "error-callback": () => {
          status.textContent = "The bot check failed to run.";
        },
      }),
    );
  }
}


export type ShareDonationUpdate = {
  waitingPetId: string;
  amountCents: number;
  goalCents: number;
  fundedCents: number;
  remainingCents: number;
  held: boolean;
  reasons: string[];
  receiptText: string;
};

/**
 * Donation form for the shared card (/c/<id>). Reuses the exact same config, bot check,
 * form token, idempotency key, and postCheckout (/api/checkout or browser-ledger) path as
 * mountFundraisingForm — no second money-writing path.
 */
export async function mountShareDonationForm(
  host: HTMLElement,
  options: {
    waitingPet: WaitingPet;
    ownerPetName: string;
    onFunded: (update: ShareDonationUpdate) => void;
    secondaryAction?: HTMLElement;
    restore?: { amountCents: number; contributorName: string; error: string; openedAt: number };
  },
): Promise<void> {
  host.replaceChildren(h("p", { class: "hint" }, "Loading the simulated support form…"));
  let config: Config;
  const localCheck = () => config.botCheck === "local";
  try {
    config = await loadConfig();
    if (!localCheck()) await loadScript();
  } catch (error) {
    const retryBtn = h("button", { type: "button", class: "button button-quiet", id: "fund-retry" }, "Try again");
    retryBtn.addEventListener("click", () => {
      configPromise = null;
      void mountShareDonationForm(host, options);
    });
    host.replaceChildren(
      h("p", { class: "warning", role: "alert" }, error instanceof Error ? error.message : "Could not load the form."),
      retryBtn,
    );
    return;
  }

  const pet = options.waitingPet;
  const tokenBox = { turnstile: "" };
  const openedAt = options.restore?.openedAt ?? Date.now();
  const status = h("p", { id: "fund-status", class: "form-status", role: "status", "aria-live": "polite" });
  if (options.restore?.error) status.textContent = options.restore.error;

  const presetValues: { value: string; cents: number | null; label: string }[] = [300, 500, 1500].map((cents) => ({
    value: String(cents),
    cents,
    label: donationPresetLabel(cents, pet.dailyCostCents),
  }));
  presetValues.push({ value: "other", cents: null, label: "Other" });

  const customInput = h("input", {
    id: "fund-custom-amount",
    type: "number",
    min: "1",
    max: "100",
    step: "1",
    value: "15",
    inputmode: "decimal",
    "aria-label": "Other simulated amount in US dollars",
    disabled: "true",
  }) as HTMLInputElement;

  const daysNote = h("p", { id: "fund-days-note", class: "hint" });

  const selectedAmountCents = (): number => {
    const picked = form.querySelector<HTMLInputElement>("input[name='fund-amt']:checked")?.value ?? "300";
    if (picked === "other") {
      const dollars = Number(customInput.value);
      return Number.isFinite(dollars) && dollars > 0 ? Math.round(dollars * 100) : 0;
    }
    return Number(picked) || 300;
  };

  const updateDaysNote = () => {
    const cents = selectedAmountCents();
    const isOther = form.querySelector<HTMLInputElement>("input[name='fund-amt']:checked")?.value === "other";
    customInput.disabled = !isOther;
    const otherWrap = form.querySelector<HTMLElement>(".fund-other-wrap");
    if (otherWrap) otherWrap.hidden = !isOther;
    if (cents <= 0) {
      daysNote.textContent = "Enter a simulated amount from $1 to $100.";
      return;
    }
    const days = formatDaysForAmount(cents, pet.dailyCostCents);
    daysNote.textContent = `${formatMoney(cents)} covers ${days} of care for ${pet.name} (${formatMoney(pet.dailyCostCents)}/day, demo assumption). Simulated.`;
  };

  const presetRow = h("div", { class: "choice-row" });
  presetValues.forEach((item, idx) => {
    const input = h("input", { type: "radio", name: "fund-amt", value: item.value }) as HTMLInputElement;
    if (idx === 0) input.checked = true;
    input.addEventListener("change", updateDaysNote);
    presetRow.append(h("label", { class: "choice" }, input, item.label));
  });
  customInput.addEventListener("input", updateDaysNote);

  const nameInput = h("input", { id: "fund-who", type: "text", maxlength: "40", autocomplete: "name", placeholder: "Optional" }) as HTMLInputElement;
  const honeypot = h("input", { type: "text", tabindex: "-1", autocomplete: "off" }) as HTMLInputElement;
  const honeypotWrap = h("label", { class: "hp" }, "Website", honeypot);
  const widget = h("div", { class: "turnstile" });
  const human = h("input", { type: "checkbox", id: "fund-human" }) as HTMLInputElement;
  const humanRow = localCheck() ? h("label", { class: "choice" }, human, "I am a person submitting a simulated gift. (Demo bot check.)") : null;

  const submitBtn = h("button", { type: "submit", class: "button", id: "fund-submit" }, `Help feed ${pet.name} (demo)`) as HTMLButtonElement;
  // Share card: the primary donate button comes right after the amount and bot check so it is
  // fully visible on the first 390x844 screen; optional name, notes and the secondary link follow.
  const actionsRow = h("div", { class: "actions share-donate-actions" }, submitBtn);
  const secondaryRow = options.secondaryAction ? h("div", { class: "actions share-secondary-actions" }, options.secondaryAction) : null;

  const form = h(
    "form",
    { class: "stack-form fund-form share-fund-form", id: "fundraising-form", "data-waiting-pet-id": pet.id },
    h(
      "fieldset",
      {},
      h("legend", {}, `Support ${pet.name}'s 30-day care (simulated)`),
      presetRow,
      h("label", { class: "field fund-other-wrap", hidden: "true" }, "Other amount (US dollars)", customInput),
    ),
    honeypotWrap,
    localCheck() ? humanRow : widget,
    actionsRow,
    daysNote,
    h("label", { class: "field" }, "Your name on the receipt (optional)", nameInput),
    h("p", { class: "sim-pill" }, "Simulated. No money moves."),
    h("p", { class: "demo-payment-note", id: "demo-payment-note" }, h("strong", {}, "Demo payment. No card needed. No money moves.")),
    secondaryRow,
    status,
  );

  const restoreForm = (amountCents: number, contributorName: string, error = GIFT_ERROR) => {
    void mountShareDonationForm(host, {
      ...options,
      restore: { amountCents, contributorName, error, openedAt },
    });
  };

  let submitting = false;

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (submitting) return;
    status.textContent = "";
    const botToken = localCheck() ? (human.checked ? LOCAL_BOT_TOKEN : "") : tokenBox.turnstile;
    if (!botToken) {
      status.textContent = localCheck() ? "Tick the box that says you are a person." : "Wait for the bot check to finish.";
      return;
    }
    const amountCents = selectedAmountCents();
    if (amountCents < 100 || amountCents > 10000) {
      status.textContent = "Enter a simulated amount from $1 to $100.";
      return;
    }

    submitting = true;
    submitBtn.disabled = true;
    const contributorName = nameInput.value;
    const hpValue = honeypot.value;
    const idempotencyKey = crypto.randomUUID();
    const local = browserLedger || Boolean(pet.isLocal);

    host.replaceChildren(
      h(
        "p",
        { id: "fund-sending", class: "form-status", role: "status", "aria-live": "polite" },
        `Sending ${formatMoney(amountCents)} to feed ${pet.name}… (demo)`,
      ),
    );

    let checkoutToken: string;
    try {
      checkoutToken = local ? "browser-local" : await fetchFormToken();
    } catch {
      restoreForm(amountCents, contributorName);
      return;
    }

    const checkout = await postCheckout(
      {
        kind: "donation",
        amountCents,
        rescueId: pet.rescueId,
        petName: options.ownerPetName,
        displayName: contributorName,
        waitingPetId: pet.id,
        turnstileToken: botToken || LOCAL_BOT_TOKEN,
        formToken: checkoutToken,
        honeypot: hpValue,
        idempotencyKey,
      },
      openedAt,
      local,
    );

    if (checkout.state !== "recorded") {
      if (checkout.state === "unknown") {
        const unknownNodes: Node[] = [
          h("p", { id: "fund-status", class: "form-status", role: "status", "aria-live": "polite" }, GIFT_UNKNOWN),
        ];
        if (options.secondaryAction) unknownNodes.push(h("div", { class: "actions" }, options.secondaryAction));
        host.replaceChildren(...unknownNodes);
        return;
      }
      restoreForm(amountCents, contributorName);
      return;
    }

    const body = checkout.body;
    const held = Boolean(body.held);
    const recordedAmount = body.amountCents ?? amountCents;
    const goalCents = body.goalCents ?? pet.goalCents;
    const fundedCents = body.fundedCents ?? (held ? pet.fundedCents : pet.fundedCents + recordedAmount);
    const remainingCents = body.remainingCents ?? Math.max(0, goalCents - fundedCents);
    const heldNote = held
      ? " It was held out of the totals (duplicate or too fast)."
      : ` Thank you for helping feed ${pet.name} (${formatMoney(recordedAmount)} demo gift).`;
    const receiptText = `Simulated receipt recorded. No money moved.${heldNote}`;

    const receiptNodes: Node[] = [
      h("p", { id: "fund-status", class: "form-status", role: "status", "aria-live": "polite" }, receiptText),
    ];
    if (remainingCents <= 0) {
      receiptNodes.push(
        h(
          "div",
          { class: "delta", id: "share-fully-funded", role: "status" },
          h("p", {}, `${pet.name} reached the ${formatMoney(goalCents)} 30-day care goal! Help another waiting pet.`),
          h(
            "div",
            { class: "actions" },
            h("a", { class: "button", href: "/start", id: "share-help-another" }, "Help another waiting pet"),
            options.secondaryAction ?? null,
          ),
        ),
      );
    } else if (options.secondaryAction) {
      receiptNodes.push(h("div", { class: "actions" }, options.secondaryAction));
    }
    host.replaceChildren(...receiptNodes);

    options.onFunded({
      waitingPetId: pet.id,
      amountCents: recordedAmount,
      goalCents,
      fundedCents,
      remainingCents,
      held,
      reasons: body.reasons ?? [],
      receiptText,
    });
  });

  if (options.restore) {
    nameInput.value = options.restore.contributorName;
    const preset = presetValues.find((item) => item.cents === options.restore!.amountCents);
    const radios = presetRow.querySelectorAll<HTMLInputElement>("input[name='fund-amt']");
    if (preset) {
      for (const radio of radios) radio.checked = radio.value === String(options.restore.amountCents);
    } else {
      for (const radio of radios) radio.checked = radio.value === "other";
      customInput.disabled = false;
      customInput.value = String(options.restore.amountCents / 100);
    }
  }

  updateDaysNote();
  host.replaceChildren(form);
  if (!localCheck() && window.turnstile && config.turnstileSiteKey) {
    widgets.push(
      window.turnstile.render(widget, {
        sitekey: config.turnstileSiteKey,
        callback: (token) => {
          tokenBox.turnstile = token;
        },
        "error-callback": () => {
          status.textContent = "The bot check failed to run.";
        },
      }),
    );
  }
}
