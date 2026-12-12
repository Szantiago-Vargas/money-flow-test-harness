/**
 * Deterministic seeded PRNG (mulberry32). Fixed seeds make every generated
 * case reproducible across runs and machines — no Math.random() in tests.
 */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface MoneyCase {
  grossCents: number;
  feeBps: number;
}

/**
 * Generate `count` deterministic (grossCents, feeBps) cases from a fixed seed.
 * gross spans the full allowed range [0, MAX_GROSS_CENTS].
 */
export function generateMoneyCases(
  seed: number,
  count: number,
  maxGrossCents: number,
): MoneyCase[] {
  const rand = mulberry32(seed);
  const cases: MoneyCase[] = [];
  for (let i = 0; i < count; i += 1) {
    cases.push({
      grossCents: Math.floor(rand() * (maxGrossCents + 1)),
      feeBps: Math.floor(rand() * 10_001),
    });
  }
  return cases;
}
