/**
 * Zero-dependency deterministic property-based testing primitives (mulberry32 PRNG).
 * Reads `HARNESS_PBT_SEED` (decimal or 0x hex) and `HARNESS_PBT_ITERATIONS` so any
 * failing CI seed can be replayed deterministically without external dependencies.
 */

export const DEFAULT_PBT_SEED = 0x5a7fc319;

export interface SeededPrng {
  readonly seed: number;
  /** Returns a deterministic float in [0, 1). */
  next(): number;
  /** Returns a deterministic unsigned 32-bit integer. */
  uint32(): number;
  /** Returns a deterministic integer in [min, maxInclusive]. */
  int(min: number, maxInclusive: number): number;
  /** Returns true with the given probability (default 0.5). */
  bool(trueProbability?: number): boolean;
  /** Picks one element from a non-empty array without mutating it. */
  pick<T>(items: readonly T[]): T;
  /** Returns a shuffled shallow copy using Fisher-Yates. */
  shuffle<T>(items: readonly T[]): T[];
  /** Derives an independent deterministic 32-bit sub-seed. */
  deriveSeed(salt: number): number;
}

export function parseSeedLiteral(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim().length === 0) return fallback >>> 0;
  const trimmed = raw.trim();
  const parsed = /^0x[0-9a-f]+$/iu.test(trimmed) ? Number.parseInt(trimmed.slice(2), 16) : Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new RangeError(`Invalid HARNESS_PBT_SEED "${raw}"; expected non-negative integer or 0x hex literal`);
  }
  return parsed >>> 0;
}

export function resolvePbtSeed(defaultSeed = DEFAULT_PBT_SEED, envVar = "HARNESS_PBT_SEED"): number {
  return parseSeedLiteral(process.env[envVar], defaultSeed);
}

export function resolvePbtIterations(defaultCount: number, envVar = "HARNESS_PBT_ITERATIONS"): number {
  const raw = process.env[envVar];
  if (raw === undefined || raw.trim().length === 0) return defaultCount;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new RangeError(`Invalid ${envVar} "${raw}"; expected positive safe integer`);
  }
  return parsed;
}

export function formatSeedHex(seed: number): string {
  return `0x${(seed >>> 0).toString(16).padStart(8, "0")}`;
}

export function createSeededPrng(initialSeed: number): SeededPrng {
  const seed = initialSeed >>> 0;
  let state = seed;

  const uint32 = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };

  const next = (): number => uint32() / 4294967296;

  const int = (min: number, maxInclusive: number): number => {
    if (!Number.isSafeInteger(min) || !Number.isSafeInteger(maxInclusive) || min > maxInclusive) {
      throw new RangeError(`Invalid integer range [${min}, ${maxInclusive}]`);
    }
    const span = maxInclusive - min + 1;
    return min + (uint32() % span);
  };

  const bool = (trueProbability = 0.5): boolean => next() < trueProbability;

  const pick = <T>(items: readonly T[]): T => {
    if (items.length === 0) throw new RangeError("Cannot pick from an empty array");
    return items[int(0, items.length - 1)]!;
  };

  const shuffle = <T>(items: readonly T[]): T[] => {
    const copy = [...items];
    for (let index = copy.length - 1; index > 0; index -= 1) {
      const swapIndex = int(0, index);
      const current = copy[index]!;
      copy[index] = copy[swapIndex]!;
      copy[swapIndex] = current;
    }
    return copy;
  };

  const deriveSeed = (salt: number): number => {
    const mixed = Math.imul(seed ^ (salt >>> 0) ^ 0x9e3779b9, 0x85ebca6b) >>> 0;
    return mixed ^ (uint32() >>> 1);
  };

  return { seed, next, uint32, int, bool, pick, shuffle, deriveSeed };
}

export async function runProperty<T>(options: {
  readonly name: string;
  readonly defaultSeed?: number;
  readonly iterations: number;
  readonly generate: (prng: SeededPrng, caseIndex: number) => T;
  readonly check: (input: T, caseIndex: number, caseSeed: number) => void | Promise<void>;
}): Promise<{ readonly rootSeed: number; readonly iterations: number }> {
  const rootSeed = resolvePbtSeed(options.defaultSeed ?? DEFAULT_PBT_SEED);
  const rootPrng = createSeededPrng(rootSeed);
  const iterations = resolvePbtIterations(options.iterations);
  for (let caseIndex = 0; caseIndex < iterations; caseIndex += 1) {
    const caseSeed = caseIndex === 0 ? rootSeed : rootPrng.uint32();
    const casePrng = createSeededPrng(caseSeed);
    const input = options.generate(casePrng, caseIndex);
    try {
      await options.check(input, caseIndex, caseSeed);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const wrapped = new Error(
        `[PBT FAILED] property="${options.name}" rootSeed=${formatSeedHex(rootSeed)} ` +
          `case=${caseIndex}/${iterations} caseSeed=${formatSeedHex(caseSeed)} ` +
          `(replay with HARNESS_PBT_SEED=${formatSeedHex(caseSeed)} HARNESS_PBT_ITERATIONS=1): ${detail}`,
        { cause: error },
      );
      throw wrapped;
    }
  }
  return { rootSeed, iterations };
}

export function runPropertySync<T>(options: {
  readonly name: string;
  readonly defaultSeed?: number;
  readonly iterations: number;
  readonly generate: (prng: SeededPrng, caseIndex: number) => T;
  readonly check: (input: T, caseIndex: number, caseSeed: number) => void;
}): { readonly rootSeed: number; readonly iterations: number } {
  const rootSeed = resolvePbtSeed(options.defaultSeed ?? DEFAULT_PBT_SEED);
  const rootPrng = createSeededPrng(rootSeed);
  const iterations = resolvePbtIterations(options.iterations);
  for (let caseIndex = 0; caseIndex < iterations; caseIndex += 1) {
    const caseSeed = caseIndex === 0 ? rootSeed : rootPrng.uint32();
    const casePrng = createSeededPrng(caseSeed);
    const input = options.generate(casePrng, caseIndex);
    try {
      options.check(input, caseIndex, caseSeed);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const wrapped = new Error(
        `[PBT FAILED] property="${options.name}" rootSeed=${formatSeedHex(rootSeed)} ` +
          `case=${caseIndex}/${iterations} caseSeed=${formatSeedHex(caseSeed)} ` +
          `(replay with HARNESS_PBT_SEED=${formatSeedHex(caseSeed)} HARNESS_PBT_ITERATIONS=1): ${detail}`,
        { cause: error },
      );
      throw wrapped;
    }
  }
  return { rootSeed, iterations };
}
