/** TF-IDF ridge text score. Must match adoption_text_model.json and the README. */

export type TextModel = {
  vocab: Record<string, number>;
  idf: number[];
  coef: number[];
  intercept: number;
};

/** ASCII words of length >= 2. Equivalent to the documented `(?a)\b\w\w+\b` pattern. */
export function tokenize(raw: string): string[] {
  return raw.toLowerCase().match(/[a-z0-9_]{2,}/g) ?? [];
}

export function textScore(raw: string, model: TextModel): number {
  const tokens = tokenize(raw);
  const grams: string[] = tokens.slice();
  for (let i = 0; i < tokens.length - 1; i++) grams.push(`${tokens[i]} ${tokens[i + 1]}`);
  const counts = new Map<string, number>();
  for (const gram of grams) counts.set(gram, (counts.get(gram) ?? 0) + 1);

  let sumSq = 0;
  const weights: { j: number; w: number }[] = [];
  for (const [term, count] of counts) {
    const j = model.vocab[term];
    if (j === undefined) continue;
    const idf = model.idf[j];
    const coef = model.coef[j];
    if (idf === undefined || coef === undefined) continue;
    const w = (1 + Math.log(count)) * idf;
    weights.push({ j, w });
    sumSq += w * w;
  }
  if (sumSq === 0) return model.intercept;
  const inv = 1 / Math.sqrt(sumSq);
  let score = model.intercept;
  for (const { j, w } of weights) score += model.coef[j]! * w * inv;
  return score;
}

export function descChars(text: string): number {
  return text.length;
}

export function descWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

export function nonLatinNote(text: string): string | null {
  const letters = text.match(/\p{L}/gu) ?? [];
  if (letters.length < 12) return null;
  const outside = letters.filter((ch) => !/[A-Za-z]/.test(ch)).length;
  if (outside / letters.length > 0.3) {
    return "A lot of this description is not written in Latin letters. The text model was trained on English and Malay listings from 2019, so here it mostly sees length and structure.";
  }
  return null;
}
