// Poisson and negative binomial distribution functions (same parameterisation as scipy.stats).
// Poisson(mu); NB(n, p): pmf(k) = C(k+n-1, k) p^n (1-p)^k.

const LANCZOS = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
  -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];

export function lgamma(x: number): number {
  if (x < 0.5) return Math.log(Math.PI / Math.abs(Math.sin(Math.PI * x))) - lgamma(1 - x);
  x -= 1;
  let a = LANCZOS[0];
  const t = x + 7.5;
  for (let i = 1; i < 9; i++) a += LANCZOS[i] / (x + i);
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
}

const EPS = 1e-16, FPMIN = 1e-300, MAXIT = 100000;

/** Regularised lower incomplete gamma P(a, x). */
export function gammaP(a: number, x: number): number {
  if (x <= 0) return 0;
  if (x < a + 1) return gser(a, x);
  return 1 - gcf(a, x);
}
/** Regularised upper incomplete gamma Q(a, x). */
export function gammaQ(a: number, x: number): number {
  if (x <= 0) return 1;
  if (x < a + 1) return 1 - gser(a, x);
  return gcf(a, x);
}
function gser(a: number, x: number): number {
  let ap = a, sum = 1 / a, del = sum;
  for (let n = 0; n < MAXIT; n++) {
    ap += 1; del *= x / ap; sum += del;
    if (Math.abs(del) < Math.abs(sum) * EPS) break;
  }
  return sum * Math.exp(-x + a * Math.log(x) - lgamma(a));
}
function gcf(a: number, x: number): number {
  let b = x + 1 - a, c = 1 / FPMIN, d = 1 / b, h = d;
  for (let i = 1; i < MAXIT; i++) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b; if (Math.abs(d) < FPMIN) d = FPMIN;
    c = b + an / c; if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < EPS) break;
  }
  return Math.exp(-x + a * Math.log(x) - lgamma(a)) * h;
}

/** Regularised incomplete beta I_x(a, b). */
export function betaI(a: number, b: number, x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const lbt = lgamma(a + b) - lgamma(a) - lgamma(b) + a * Math.log(x) + b * Math.log1p(-x);
  const bt = Math.exp(lbt);
  if (x < (a + 1) / (a + b + 2)) return bt * betacf(a, b, x) / a;
  return 1 - bt * betacf(b, a, 1 - x) / b;
}
function betacf(a: number, b: number, x: number): number {
  const qab = a + b, qap = a + 1, qam = a - 1;
  let c = 1, d = 1 - qab * x / qap;
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d;
  let h = d;
  for (let m = 1; m < MAXIT; m++) {
    const m2 = 2 * m;
    let aa = m * (b - m) * x / ((qam + m2) * (a + m2));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d; h *= d * c;
    aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < EPS) break;
  }
  return h;
}

// ------------------------------------------------------------------ Poisson
export function poisCdf(k: number, mu: number): number {
  k = Math.floor(k);
  if (k < 0) return 0;
  if (mu <= 0) return 1;
  return gammaQ(k + 1, mu);
}
export function poisSf(k: number, mu: number): number {
  k = Math.floor(k);
  if (k < 0) return 1;
  if (mu <= 0) return 0;
  return gammaP(k + 1, mu);
}
// ------------------------------------------------------------------ negative binomial
export function nbCdf(k: number, n: number, p: number): number {
  k = Math.floor(k);
  if (k < 0) return 0;
  return betaI(n, k + 1, p);
}
export function nbSf(k: number, n: number, p: number): number {
  k = Math.floor(k);
  if (k < 0) return 1;
  return betaI(k + 1, n, 1 - p);
}

/** Smallest integer k >= 0 with cdf(k) >= q. */
function discretePpf(q: number, cdf: (k: number) => number, mean: number, sd: number): number {
  if (q <= 0) return 0;
  // start near the normal approximation, then bracket and bisect
  let hi = Math.max(1, Math.ceil(mean + 4 * sd + 2));
  while (cdf(hi) < q) { hi *= 2; if (hi > 1e9) return Infinity; }
  let lo = -1; // cdf(lo) < q by definition
  const g = Math.floor(mean + 3.09 * sd);
  if (g > 0 && g < hi) { if (cdf(g) >= q) hi = g; else lo = g; }
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (cdf(mid) >= q) hi = mid; else lo = mid;
  }
  return hi;
}

export interface Dist { poi: boolean; n: number; p: number }
/** Same rule as optimization._nb_params: Poisson when var <= 1.0001 mean. */
export function nbParams(mean: number, variance: number): Dist {
  const v = Math.max(variance, mean);
  const poi = v <= mean * 1.0001;
  const p = poi ? 1 : mean / v;
  const n = poi ? 1 : mean * p / (1 - p);
  return { poi, n, p };
}
/** P(D > x); `shift` is added to the NB size (size-biased law). 0 when mean <= 0. */
export function sf(x: number, mean: number, d: Dist, shift = 0): number {
  if (!(mean > 0)) return 0;
  return d.poi ? poisSf(x, mean) : nbSf(x, d.n + shift, d.p);
}
/** E[(D - S)^+] in closed form. */
export function loss(S: number, mean: number, variance: number): number {
  if (!(mean > 0)) return 0;
  const d = nbParams(mean, variance);
  const t1 = d.poi ? poisSf(S - 1, mean) : nbSf(S - 1, d.n + 1, d.p);
  const t2 = sf(S, mean, d);
  return Math.max(mean * t1 - S * t2, 0);
}
export function ppf(q: number, mean: number, variance: number): number {
  if (!(mean > 0)) return 0;
  const d = nbParams(mean, variance);
  const sd = Math.sqrt(Math.max(variance, mean));
  return d.poi ? discretePpf(q, k => poisCdf(k, mean), mean, sd)
    : discretePpf(q, k => nbCdf(k, d.n, d.p), mean, sd);
}
export function pmf0(mean: number, variance: number): number {
  const d = nbParams(mean, variance);
  return d.poi ? Math.exp(-mean) : Math.pow(d.p, d.n);
}
