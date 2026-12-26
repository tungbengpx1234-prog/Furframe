import { saveBrowserWrite } from "./browser-ledger";
import { RESCUES } from "../shared/codes";
import { LOCAL_BOT_TOKEN } from "../shared/bot";
import { DEMO_PAYMENT_NOTE, formatDaysForAmount, formatMoney, type WaitingPet } from "../shared/fundraising";
import type { WriteBody } from "../shared/ledger";
import { h, money } from "./dom";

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
    options.kind === "donation" ? h("p", { class: "demo-payment-note", id: "demo-payment-note" }, DEMO_PAYMENT_NOTE) : null,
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
    options.kind === "donation" || options.kind === "pledge"
      ? h("p", { class: "demo-payment-note" }, DEMO_PAYMENT_NOTE)
      : null,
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

export type FundraisingSubmitUpdate = {
  waitingPetId: string;
  amountCents: number;
  goalCents: number;
  fundedCents: number;
  remainingCents: number;
  held: boolean;
  reasons: string[];
  cardPath: string | null;
};

export async function mountFundraisingForm(
  host: HTMLElement,
  options: {
    waitingPet: WaitingPet;
    petName: () => string;
    story: () => string;
    appeal: () => number | null;
    p30: () => number | null;
    waitBand: () => string;
    photoJpeg: () => Promise<string | null>;
    onFunded: (update: FundraisingSubmitUpdate) => void;
    onSkip: (publishWithoutGift: () => Promise<string | null>) => void;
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
  const tokenBox = { turnstile: "", donationForm: "", cardForm: "" };
  const openedAt = Date.now();
  const status = h("p", { id: "fund-status", class: "form-status", role: "status", "aria-live": "polite" });
  const retryHost = h("div", { id: "fund-retry-host" });

  const oneDayCents = 300;
  const presetValues: { value: string; cents: number | null; label: string }[] = [
    { value: String(oneDayCents), cents: oneDayCents, label: `$3 · ${formatDaysForAmount(oneDayCents, pet.dailyCostCents)}` },
    { value: "500", cents: 500, label: "$5" },
    { value: "1000", cents: 1000, label: "$10" },
    { value: "other", cents: null, label: "Other" },
  ];
  if (pet.dailyCostCents === 300) presetValues[0]!.label = "$3 · 1 day";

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
    const picked = form.querySelector<HTMLInputElement>("input[name='fund-amt']:checked")?.value ?? String(oneDayCents);
    if (picked === "other") {
      const dollars = Number(customInput.value);
      return Number.isFinite(dollars) && dollars > 0 ? Math.round(dollars * 100) : 0;
    }
    return Number(picked) || oneDayCents;
  };

  const updateDaysNote = () => {
    const cents = selectedAmountCents();
    const isOther = form.querySelector<HTMLInputElement>("input[name='fund-amt']:checked")?.value === "other";
    customInput.disabled = !isOther;
    if (cents <= 0) {
      daysNote.textContent = "Enter a simulated amount from $1 to $100.";
      return;
    }
    const days = formatDaysForAmount(cents, pet.dailyCostCents);
    daysNote.textContent = `${formatMoney(cents)} covers ${days} of care for ${pet.name} (${formatMoney(pet.dailyCostCents)}/day). Simulated.`;
  };

  const presetRow = h("div", { class: "choice-row", role: "radiogroup", "aria-label": "Simulated gift amount" });
  presetValues.forEach((item, idx) => {
    const input = h("input", { type: "radio", name: "fund-amt", value: item.value }) as HTMLInputElement;
    if (idx === 0) input.checked = true;
    input.addEventListener("change", updateDaysNote);
    presetRow.append(h("label", { class: "choice" }, input, item.label));
  });
  customInput.addEventListener("input", updateDaysNote);

  const nameInput = h("input", { id: "fund-who", type: "text", maxlength: "40", autocomplete: "name", placeholder: "Optional" }) as HTMLInputElement;
  const cardNumberInput = h("input", {
    id: "fund-card-number",
    class: "card-number",
    inputmode: "numeric",
    autocomplete: "off",
    placeholder: "4242 4242 4242 4242",
    value: "4242 4242 4242 4242",
    "aria-label": "Test card number",
  }) as HTMLInputElement;
  const honeypot = h("input", { type: "text", tabindex: "-1", autocomplete: "off" }) as HTMLInputElement;
  const honeypotWrap = h("label", { class: "hp" }, "Website", honeypot);
  const widget = h("div", { class: "turnstile" });
  const human = h("input", { type: "checkbox", id: "fund-human" }) as HTMLInputElement;
  const humanRow = localCheck()
    ? h("label", { class: "choice" }, human, "I am a person submitting a simulated gift. (Demo bot check.)")
    : null;

  const submitBtn = h("button", { type: "submit", class: "button", id: "fund-submit" }, `Help feed ${pet.name} (demo)`) as HTMLButtonElement;
  const skipBtn = h("button", { type: "button", class: "button button-quiet", id: "fund-skip" }, "Skip and get my card") as HTMLButtonElement;

  const showRetry = (message: string, onRetry: () => void) => {
    status.textContent = message;
    const btn = h("button", { type: "button", class: "button button-quiet", id: "fund-retry" }, "Try again");
    btn.addEventListener("click", () => {
      retryHost.replaceChildren();
      onRetry();
    });
    retryHost.replaceChildren(btn);
  };

  const fetchTokens = async (): Promise<boolean> => {
    if (browserLedger || pet.isLocal) {
      tokenBox.donationForm = "browser-local";
      tokenBox.cardForm = "browser-local";
      return true;
    }
    try {
      const [t1, t2] = await Promise.all([
        fetch("/api/form-token").then(async (res) => {
          if (!res.ok) throw new Error(`Could not start form (HTTP ${res.status}).`);
          return (await res.json()) as { id?: string; error?: string };
        }),
        fetch("/api/form-token").then(async (res) => {
          if (!res.ok) throw new Error(`Could not start form (HTTP ${res.status}).`);
          return (await res.json()) as { id?: string; error?: string };
        }),
      ]);
      if (!t1.id || !t2.id) throw new Error(t1.error || t2.error || "Could not start the form.");
      tokenBox.donationForm = t1.id;
      tokenBox.cardForm = t2.id;
      retryHost.replaceChildren();
      return true;
    } catch (error) {
      showRetry(`${error instanceof Error ? error.message : "Network error."} Check your connection and try again.`, () => void fetchTokens());
      return false;
    }
  };

  const publishCardRecord = async (waitingPetId: string | null): Promise<string | null> => {
    const botToken = localCheck() ? LOCAL_BOT_TOKEN : tokenBox.turnstile;
    const photoJpeg = await options.photoJpeg();
    if (!photoJpeg) return null;
    const cardPayload: Record<string, unknown> = {
      kind: "card",
      rescueId: pet.rescueId,
      petName: options.petName(),
      displayName: nameInput.value,
      story: options.story(),
      appeal: options.appeal(),
      p30: options.p30(),
      waitBand: options.waitBand(),
      photoJpeg,
      waitingPetId,
      turnstileToken: botToken || LOCAL_BOT_TOKEN,
      formToken: tokenBox.cardForm || "browser-local",
      honeypot: honeypot.value,
    };
    if (browserLedger || pet.isLocal) {
      const saved = saveBrowserWrite(cardPayload as WriteBody, openedAt);
      return saved.ok ? saved.path : null;
    }
    const res = await fetch("/api/cards", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(cardPayload),
    });
    const data = (await res.json()) as SubmitResult;
    if (!res.ok || !data.ok) return null;
    return data.path ?? null;
  };

  skipBtn.addEventListener("click", () => {
    options.onSkip(() => publishCardRecord(null));
  });

  const form = h(
    "form",
    { class: "stack-form fund-form", id: "fundraising-form" },
    h("p", { class: "sim-pill" }, "Simulated. No money moves."),
    h(
      "fieldset",
      {},
      h("legend", {}, `Support ${pet.name}'s 30-day care (simulated)`),
      presetRow,
      h("label", { class: "field fund-other-wrap" }, "Other amount (US dollars)", customInput),
      daysNote,
    ),
    h("label", { class: "field" }, "Your name on the receipt (optional)", nameInput),
    h(
      "fieldset",
      { class: "fake-card" },
      h("legend", {}, "Test card, simulated"),
      h("p", { class: "hint" }, "Use 4242 4242 4242 4242, any future date, any CVC. The number stays in this browser. Do not type a real card."),
      h("label", { class: "field" }, "Card number", cardNumberInput),
      h(
        "div",
        { class: "split" },
        h("label", { class: "field" }, "Expiry", h("input", { autocomplete: "off", placeholder: "12 / 30", value: "12 / 30", "aria-label": "Test card expiry" })),
        h("label", { class: "field" }, "CVC", h("input", { autocomplete: "off", placeholder: "123", value: "123", "aria-label": "Test card CVC" })),
      ),
    ),
    honeypotWrap,
    localCheck() ? humanRow : widget,
    h("p", { class: "demo-payment-note", id: "demo-payment-note" }, DEMO_PAYMENT_NOTE),
    h("div", { class: "actions" }, submitBtn, skipBtn),
    status,
    retryHost,
  );

  const doSubmit = async () => {
    status.textContent = "";
    retryHost.replaceChildren();
    const botToken = localCheck() ? (human.checked ? LOCAL_BOT_TOKEN : "") : tokenBox.turnstile;
    if (!tokenBox.donationForm) {
      const ok = await fetchTokens();
      if (!ok) return;
    }
    if (!botToken) {
      status.textContent = localCheck() ? "Tick the box that says you are a person." : "Wait for the bot check to finish.";
      return;
    }
    const cardNumber = cardNumberInput.value.replace(/\s+/g, "");
    if (cardNumber !== "4242424242424242") {
      status.textContent = "This demo only accepts the test number 4242 4242 4242 4242. Do not enter a real card.";
      return;
    }
    const amountCents = selectedAmountCents();
    if (amountCents < 100 || amountCents > 10000) {
      status.textContent = "Enter a simulated amount from $1 to $100.";
      return;
    }
    submitBtn.disabled = true;
    try {
      const payload: Record<string, unknown> = {
        kind: "donation",
        amountCents,
        rescueId: pet.rescueId,
        petName: options.petName(),
        displayName: nameInput.value,
        waitingPetId: pet.id,
        turnstileToken: botToken,
        formToken: tokenBox.donationForm,
        honeypot: honeypot.value,
      };
      type CheckoutResult = SubmitResult & {
        amountCents?: number | null;
        goalCents?: number | null;
        fundedCents?: number | null;
        remainingCents?: number | null;
      };
      let body: CheckoutResult;
      if (browserLedger || pet.isLocal) {
        const saved = saveBrowserWrite(payload as WriteBody, openedAt);
        body = saved.ok ? saved : { ok: false, error: saved.error };
      } else {
        const response = await fetch("/api/checkout", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
        body = (await response.json()) as CheckoutResult;
        if (!response.ok) body.ok = false;
      }
      if (!body.ok) {
        showRetry(body.error || "Could not record the simulated gift.", () => void doSubmit());
        return;
      }
      const cardPath = await publishCardRecord(body.held ? null : pet.id);
      const heldNote = body.held
        ? " It was held out of the totals (duplicate or too fast)."
        : ` ${options.petName()} is helping feed ${pet.name}.`;
      status.textContent = `Simulated receipt recorded. No money moved.${heldNote}`;
      if (cardPath) {
        status.append(" ", h("a", { href: cardPath, id: "fund-share-link" }, "Open shared card"));
      }
      options.onFunded({
        waitingPetId: pet.id,
        amountCents: body.amountCents ?? amountCents,
        goalCents: body.goalCents ?? pet.goalCents,
        fundedCents: body.fundedCents ?? (body.held ? pet.fundedCents : pet.fundedCents + amountCents),
        remainingCents: body.remainingCents ?? Math.max(0, pet.goalCents - pet.fundedCents - (body.held ? 0 : amountCents)),
        held: Boolean(body.held),
        reasons: body.reasons ?? [],
        cardPath,
      });
      tokenBox.donationForm = "";
      tokenBox.cardForm = "";
      await fetchTokens();
    } catch (error) {
      showRetry(`${error instanceof Error ? error.message : "Network error."} Nothing was charged. Try again.`, () => void doSubmit());
    } finally {
      submitBtn.disabled = false;
    }
  };

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void doSubmit();
  });

  updateDaysNote();
  host.replaceChildren(form);
  await fetchTokens();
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
