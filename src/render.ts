function canvas(width: number, height: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const node = document.createElement("canvas");
  node.width = width;
  node.height = height;
  const ctx = node.getContext("2d");
  if (!ctx) throw new Error("Could not draw.");
  return { canvas: node, ctx };
}

function cover(ctx: CanvasRenderingContext2D, bitmap: ImageBitmap, x: number, y: number, w: number, h: number) {
  const scale = Math.max(w / bitmap.width, h / bitmap.height);
  const dw = bitmap.width * scale;
  const dh = bitmap.height * scale;
  ctx.drawImage(bitmap, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
}

/** Draw the whole photo inside the box (no cropping), centered, so heads and bodies stay visible. */
function contain(ctx: CanvasRenderingContext2D, bitmap: ImageBitmap, x: number, y: number, w: number, h: number) {
  const scale = Math.min(w / bitmap.width, h / bitmap.height);
  const dw = bitmap.width * scale;
  const dh = bitmap.height * scale;
  ctx.drawImage(bitmap, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
}

function wrap(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, maxWidth: number, lineHeight: number, maxLines: number) {
  const words = text.split(/\s+/);
  let line = "";
  let lines = 0;
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (ctx.measureText(next).width > maxWidth && line) {
      ctx.fillText(line, x, y);
      y += lineHeight;
      lines += 1;
      line = word;
      if (lines >= maxLines - 1) break;
    } else line = next;
  }
  if (line && lines < maxLines) ctx.fillText(line, x, y);
}

export async function fontsReady() {
  await document.fonts.ready;
  await Promise.all([
    document.fonts.load("600 64px Fraunces"),
    document.fonts.load("500 28px Fraunces"),
    document.fonts.load("600 24px 'Source Sans 3'"),
  ]).catch(() => undefined);
}

export type AdoptionCardText = {
  name: string;
  story: string;
  appeal: number | null;
  p30: number | null;
  wait: string;
  /** Shown on the card when the last score no longer matches the cover photo or listing. */
  notice?: string | null;
  /** Pet-check warning for the cover photo, if any. */
  warning?: string | null;
  /**
   * Owner portrait card (fundraising flow). When set, the card shows only the photo, the pet's name,
   * this one sentence, and the small simulation footer. The owner's pet is not waiting for adoption,
   * so appeal, adoption outlook, and wait band are not drawn.
   */
  ownerLine?: string | null;
};

/** The lines the adoption card draws, in drawing order. Shared with the accessible text version. */
export function adoptionCardLines(input: AdoptionCardText): {
  name: string;
  appeal: string;
  chance: string;
  wait: string;
  story: string;
  footer: string;
} {
  return {
    name: input.name.slice(0, 28) || "A pet",
    appeal: input.appeal === null ? "Not scored" : `Appeal ${input.appeal.toFixed(0)}`,
    chance: input.p30 === null ? "Adoption outlook not scored" : `${Math.round(input.p30 * 100)}% chance within 30 days`,
    wait: input.wait || "Score the photo to see a wait band",
    story: input.story || "Looking for a home.",
    footer: "FurFrame Photo Coach  ·  Simulated card  ·  No real payment",
  };
}

/** Screen-reader description of everything drawn on the adoption card canvas. */
export function adoptionCardLabel(input: AdoptionCardText): string {
  const lines = adoptionCardLines(input);
  if (input.ownerLine) {
    const ownerParts = [`Card for ${lines.name}.`, input.ownerLine];
    if (input.warning) ownerParts.push(`Warning: ${input.warning}`);
    ownerParts.push(`${lines.footer}.`);
    return ownerParts.join(" ").replace(/\s+/g, " ");
  }
  const parts = [
    `Adoption card for ${lines.name}.`,
    `${lines.appeal}.`,
    `${lines.chance}.`,
    `${lines.wait}.`,
    `Description: ${lines.story}`,
  ];
  if (input.notice) parts.push(input.notice);
  if (input.warning) parts.push(`Warning: ${input.warning}`);
  parts.push(`${lines.footer}.`);
  return parts.join(" ").replace(/\s+/g, " ");
}

export async function drawAdoptionCard(input: AdoptionCardText & { bitmap: ImageBitmap }): Promise<HTMLCanvasElement> {
  await fontsReady();
  const { canvas: node, ctx } = canvas(1080, 1350);
  ctx.fillStyle = "#f3ecdf";
  ctx.fillRect(0, 0, 1080, 1350);
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, 1080, 760);
  ctx.clip();
  if (input.ownerLine) {
    // Owner card: fit the whole photo so the pet's head is never cut off.
    ctx.fillStyle = "#e7dccb";
    ctx.fillRect(0, 0, 1080, 760);
    contain(ctx, input.bitmap, 0, 0, 1080, 760);
  } else {
    cover(ctx, input.bitmap, 0, 0, 1080, 760);
  }
  ctx.restore();
  ctx.fillStyle = "#1e3a2f";
  ctx.fillRect(0, 760, 1080, 590);
  ctx.fillStyle = "#f3ecdf";
  ctx.font = "600 72px Fraunces, Georgia, serif";
  const lines = adoptionCardLines(input);
  if (input.ownerLine) {
    ctx.fillText(lines.name, 64, 880);
    ctx.font = "400 40px 'Source Sans 3', sans-serif";
    wrap(ctx, input.ownerLine, 64, 970, 950, 54, 3);
    ctx.font = "600 22px 'Source Sans 3', sans-serif";
    ctx.fillStyle = "#f6efe4";
    ctx.fillText(lines.footer, 64, 1280);
    node.setAttribute("role", "img");
    node.setAttribute("aria-label", adoptionCardLabel(input));
    return node;
  }
  ctx.fillText(lines.name, 64, 860);
  ctx.font = "600 28px 'Source Sans 3', sans-serif";
  ctx.fillText(lines.appeal, 64, 930);
  ctx.fillText(lines.chance, 64, 976);
  ctx.font = "400 26px 'Source Sans 3', sans-serif";
  ctx.fillText(lines.wait, 64, 1024);
  ctx.font = "400 30px 'Source Sans 3', sans-serif";
  wrap(ctx, lines.story, 64, 1090, 940, 40, 3);
  ctx.font = "600 22px 'Source Sans 3', sans-serif";
  ctx.fillStyle = "#f6efe4";
  ctx.fillText(lines.footer, 64, 1280);
  node.setAttribute("role", "img");
  node.setAttribute("aria-label", adoptionCardLabel(input));
  return node;
}

export async function drawEnhanced(bitmap: ImageBitmap): Promise<HTMLCanvasElement> {
  const size = 1080;
  const { canvas: node, ctx } = canvas(size, size);
  ctx.fillStyle = "#1c1915";
  ctx.fillRect(0, 0, size, size);
  ctx.filter = "blur(28px)";
  cover(ctx, bitmap, -40, -40, size + 80, size + 80);
  ctx.filter = "none";
  ctx.save();
  ctx.beginPath();
  ctx.ellipse(size / 2, size * 0.46, size * 0.33, size * 0.38, 0, 0, Math.PI * 2);
  ctx.clip();
  cover(ctx, bitmap, 0, 0, size, size);
  const image = ctx.getImageData(0, 0, size, size);
  const data = image.data;
  for (let i = 0; i < data.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      const x = data[i + c]! / 255;
      data[i + c] = Math.max(0, Math.min(255, ((x - 0.5) * 1.08 + 0.52) * 255));
    }
  }
  ctx.putImageData(image, 0, 0);
  ctx.restore();
  const glow = ctx.createRadialGradient(size * 0.5, size * 0.42, size * 0.1, size * 0.5, size * 0.5, size * 0.72);
  glow.addColorStop(0, "rgba(255,244,220,0.12)");
  glow.addColorStop(1, "rgba(20,12,8,0.35)");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, size, size);
  return node;
}

export async function drawPoster(bitmap: ImageBitmap, kind: "adopt" | "birthday", name: string): Promise<HTMLCanvasElement> {
  await fontsReady();
  const { canvas: node, ctx } = canvas(1080, 1350);
  ctx.fillStyle = kind === "birthday" ? "#f6e2c4" : "#f3ecdf";
  ctx.fillRect(0, 0, 1080, 1350);
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(70, 70, 940, 860, 28);
  ctx.clip();
  cover(ctx, bitmap, 70, 70, 940, 860);
  ctx.restore();
  ctx.fillStyle = "#1e3a2f";
  ctx.font = "600 64px Fraunces, Georgia, serif";
  ctx.fillText(kind === "birthday" ? "Happy birthday" : "Adopt me", 80, 1060);
  ctx.font = "500 42px Fraunces, Georgia, serif";
  ctx.fillText(name.slice(0, 32) || "This pet", 80, 1130);
  ctx.font = "400 26px 'Source Sans 3', sans-serif";
  ctx.fillStyle = "#4a433c";
  ctx.fillText("FurFrame portrait  ·  Simulated  ·  Not a real listing", 80, 1240);
  return node;
}
