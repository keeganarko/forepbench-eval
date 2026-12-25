import type { BootstrapCI, KappaResult, WilsonCI } from "./types.js";

/**
 * Deterministic xorshift32 PRNG for reproducible bootstrap confidence intervals.
 */
function makeRng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

/**
 * Compute Cohen's kappa for pairwise binary agreement (used in FoRepBench Table 4
 * to audit LLM-as-a-Judge agreement against execution/human truth).
 * Returns kappa = null when expected chance agreement pe == 1 (kappa is undefined).
 */
export function cohensKappa(a: readonly boolean[], b: readonly boolean[]): KappaResult {
  if (a.length !== b.length || a.length === 0) {
    throw new Error("cohensKappa requires two non-empty boolean arrays of equal length.");
  }

  let bothTrue = 0;
  let aTrueBFalse = 0;
  let aFalseBTrue = 0;
  let bothFalse = 0;

  for (let i = 0; i < a.length; i++) {
    const ai = a[i];
    const bi = b[i];
    if (ai && bi) bothTrue++;
    else if (ai && !bi) aTrueBFalse++;
    else if (!ai && bi) aFalseBTrue++;
    else bothFalse++;
  }

  const n = a.length;
  const po = (bothTrue + bothFalse) / n;
  const pATrue = (bothTrue + aTrueBFalse) / n;
  const pBTrue = (bothTrue + aFalseBTrue) / n;
  const pAFalse = 1 - pATrue;
  const pBFalse = 1 - pBTrue;
  const pe = pATrue * pBTrue + pAFalse * pBFalse;

  const kappa = Math.abs(1 - pe) < 1e-12 ? null : (po - pe) / (1 - pe);

  return {
    kappa,
    observedAgreement: po,
    expectedAgreement: pe,
    n,
    matrix: { bothTrue, aTrueBFalse, aFalseBTrue, bothFalse },
  };
}

/**
 * Seeded percentile bootstrap 95% CI for Cohen's kappa.
 */
export function kappaBootstrapCI(
  a: readonly boolean[],
  b: readonly boolean[],
  resamples = 2000,
  seed = 42,
): { estimate: number | null; low: number | null; high: number | null; validResamples: number } {
  const base = cohensKappa(a, b);
  if (base.kappa === null) {
    return { estimate: null, low: null, high: null, validResamples: 0 };
  }
  const rng = makeRng(seed);
  const n = a.length;
  const vals: number[] = [];
  for (let r = 0; r < resamples; r++) {
    const sa: boolean[] = new Array(n);
    const sb: boolean[] = new Array(n);
    for (let i = 0; i < n; i++) {
      const idx = Math.floor(rng() * n);
      sa[i] = a[idx]!;
      sb[i] = b[idx]!;
    }
    const k = cohensKappa(sa, sb).kappa;
    if (k !== null) vals.push(k);
  }
  if (vals.length === 0) {
    return { estimate: base.kappa, low: null, high: null, validResamples: 0 };
  }
  vals.sort((x, y) => x - y);
  const low = vals[Math.floor(0.025 * vals.length)]!;
  const high = vals[Math.min(vals.length - 1, Math.floor(0.975 * vals.length))]!;
  return { estimate: base.kappa, low, high, validResamples: vals.length };
}

/**
 * 95% Wilson score confidence interval for i.i.d. binomial pass rates.
 */
export function wilsonCI(successes: number, total: number, z = 1.959963984540054): WilsonCI {
  if (total <= 0) {
    return { rate: 0, low: 0, high: 0, successes: 0, total: 0 };
  }
  const p = successes / total;
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const half = (z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)) / denom;
  return {
    rate: p,
    low: Math.max(0, center - half),
    high: Math.min(1, center + half),
    successes,
    total,
  };
}

/**
 * Cluster-level percentile bootstrap 95% CI.
 * Accounts for correlated synthetic cases generated from shared templates/error families.
 */
export function clusterBootstrapCI(
  items: ReadonlyArray<{ clusterId: string; pass: boolean }>,
  resamples = 2000,
  seed = 42,
): BootstrapCI {
  if (items.length === 0) {
    return { estimate: 0, low: 0, high: 0, clusters: 0, resamples };
  }
  const byCluster = new Map<string, boolean[]>();
  for (const it of items) {
    const arr = byCluster.get(it.clusterId) ?? [];
    arr.push(it.pass);
    byCluster.set(it.clusterId, arr);
  }
  const clusters = [...byCluster.values()];
  const k = clusters.length;
  const estimate = items.filter((x) => x.pass).length / items.length;

  const rng = makeRng(seed);
  const rates: number[] = new Array(resamples);
  for (let r = 0; r < resamples; r++) {
    let passCount = 0;
    let totalCount = 0;
    for (let j = 0; j < k; j++) {
      const grp = clusters[Math.floor(rng() * k)]!;
      for (let m = 0; m < grp.length; m++) {
        if (grp[m]) passCount++;
        totalCount++;
      }
    }
    rates[r] = totalCount === 0 ? 0 : passCount / totalCount;
  }
  rates.sort((x, y) => x - y);
  return {
    estimate,
    low: rates[Math.floor(0.025 * resamples)]!,
    high: rates[Math.min(resamples - 1, Math.floor(0.975 * resamples))]!,
    clusters: k,
    resamples,
  };
}

function logBinomCoeff(n: number, k: number): number {
  let res = 0;
  const m = Math.min(k, n - k);
  for (let i = 1; i <= m; i++) {
    res += Math.log(n - m + i) - Math.log(i);
  }
  return res;
}

/**
 * Two-sided exact McNemar p-value for paired binary evaluation outcomes.
 */
export function mcnemarExactPValue(aOnly: number, bOnly: number): number {
  const n = aOnly + bOnly;
  if (n === 0) return 1.0;
  const k = Math.min(aOnly, bOnly);
  const logHalfN = -n * Math.LN2;
  let tail = 0;
  for (let i = 0; i <= k; i++) {
    tail += Math.exp(logBinomCoeff(n, i) + logHalfN);
  }
  return Math.min(1.0, 2 * tail);
}
