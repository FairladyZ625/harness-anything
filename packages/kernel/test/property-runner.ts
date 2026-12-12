import assert from "node:assert/strict";
import fc from "fast-check";

const seed = Number(process.env.HA_PROP_SEED ?? 20261212);
const scale = Number(process.env.HA_PROP_SCALE ?? 1);
assert.ok(
  Number.isInteger(seed) && seed === (seed | 0) && process.env.HA_PROP_SEED?.trim() !== "",
  "HA_PROP_SEED must be a signed 32-bit integer",
);
assert.ok(Number.isSafeInteger(scale) && scale > 0, "HA_PROP_SCALE must be a positive integer");

export async function checkProperty<T>(
  file: string,
  runs: number,
  property: fc.IProperty<[T]> | fc.IAsyncProperty<[T]>,
) {
  const numRuns = runs * scale;
  console.info(`[PROPERTY] seed=${seed} scale=${scale} runs=${numRuns}`);
  try {
    await fc.assert(property, { seed, numRuns });
  } catch (error) {
    console.error(`[PROPERTY REPRO] HA_PROP_SEED=${seed} HA_PROP_SCALE=${scale} node --test ${file}`);
    throw error;
  }
}
