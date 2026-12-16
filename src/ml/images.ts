const MODEL_SIZE = 224;

export async function decodeImage(source: Blob | string): Promise<{
  bitmap: ImageBitmap;
  width: number;
  height: number;
  displayUrl: string;
  revoke: boolean;
}> {
  const blob = typeof source === "string" ? await (await fetch(source)).blob() : source;
  const bitmap = await createImageBitmap(blob, { imageOrientation: "from-image" });
  if (typeof source === "string") {
    return { bitmap, width: bitmap.width, height: bitmap.height, displayUrl: source, revoke: false };
  }
  return {
    bitmap,
    width: bitmap.width,
    height: bitmap.height,
    displayUrl: URL.createObjectURL(blob),
    revoke: true,
  };
}

/** EXIF is already applied on the bitmap. Squash the full frame to 224×224, no crop, RGB/255, NCHW. */
export function tensorFromBitmap(bitmap: ImageBitmap): Float32Array {
  const canvas = document.createElement("canvas");
  canvas.width = MODEL_SIZE;
  canvas.height = MODEL_SIZE;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("This browser could not read pixels from the photo.");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, MODEL_SIZE, MODEL_SIZE);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bitmap, 0, 0, MODEL_SIZE, MODEL_SIZE);
  const { data } = ctx.getImageData(0, 0, MODEL_SIZE, MODEL_SIZE);
  const plane = MODEL_SIZE * MODEL_SIZE;
  const out = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) {
    const p = i * 4;
    out[i] = data[p]! / 255;
    out[plane + i] = data[p + 1]! / 255;
    out[2 * plane + i] = data[p + 2]! / 255;
  }
  return out;
}

export async function jpegDataUrl(bitmap: ImageBitmap): Promise<string> {
  let maxSide = 960;
  let quality = 0.72;
  let url = "";
  for (let attempt = 0; attempt < 4; attempt++) {
    const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Could not prepare the card photo.");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(bitmap, 0, 0, width, height);
    url = canvas.toDataURL("image/jpeg", quality);
    if (url.length < 500_000) return url;
    quality = Math.max(0.4, quality - 0.12);
    maxSide = Math.round(maxSide * 0.8);
  }
  return url;
}
