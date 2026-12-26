import assert from "node:assert/strict";
import test from "node:test";
import { cachedRetryable } from "../src/ml/cached.ts";
import { adoptionCardLabel, adoptionCardLines } from "../src/render.ts";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("a rejected cached promise is forgotten so the next call retries", async () => {
  let slot: Promise<string> | null = null;
  let attempts = 0;
  const load = () =>
    cachedRetryable(
      () => slot,
      (value) => (slot = value),
      () => {
        attempts += 1;
        return attempts === 1 ? Promise.reject(new Error("network down")) : Promise.resolve("loaded");
      },
    );

  await assert.rejects(load(), /network down/);
  // Give the reset handler a turn, as a later user click would.
  await tick();
  assert.equal(slot, null, "failed promise must not stay cached");
  assert.equal(await load(), "loaded");
  assert.equal(attempts, 2);
  // A successful load stays cached.
  assert.equal(await load(), "loaded");
  assert.equal(attempts, 2);
});

test("concurrent callers share one attempt, and a later retry starts fresh after rejection", async () => {
  let slot: Promise<string> | null = null;
  let attempts = 0;
  let failFirst: (error: Error) => void = () => undefined;
  const start = () => {
    attempts += 1;
    if (attempts === 1) return new Promise<string>((_, reject) => (failFirst = reject));
    return Promise.resolve("second");
  };
  const load = () => cachedRetryable(() => slot, (value) => (slot = value), start);
  const a = load();
  const b = load();
  assert.equal(a, b);
  assert.equal(attempts, 1);
  failFirst(new Error("boom"));
  await assert.rejects(a, /boom/);
  await assert.rejects(b, /boom/);
  await tick();
  assert.equal(await load(), "second");
  assert.equal(attempts, 2);
});

test("card label carries the name, scores, description, and warnings drawn on the canvas", () => {
  const input = {
    name: "Sunny",
    story: "Sunny is a two year old Labrador.",
    appeal: 45.6,
    p30: 0.67,
    wait: "Likely within a week",
    warning: "No dog or cat found.",
  };
  const lines = adoptionCardLines(input);
  assert.equal(lines.appeal, "Appeal 46");
  assert.equal(lines.chance, "67% chance within 30 days");
  const label = adoptionCardLabel(input);
  for (const part of ["Sunny", "Appeal 46", "67% chance within 30 days", "Likely within a week", "Sunny is a two year old Labrador.", "Warning: No dog or cat found."]) {
    assert.ok(label.includes(part), "label missing " + part + ": " + label);
  }
  const unscored = adoptionCardLabel({ name: "Sunny", story: "Not scored yet.", appeal: null, p30: null, wait: "", notice: "Score again." });
  assert.ok(unscored.includes("Not scored"));
  assert.ok(unscored.includes("Adoption outlook not scored"));
  assert.ok(unscored.includes("Score again."));
  assert.ok(!unscored.includes("Appeal 46"));
});
