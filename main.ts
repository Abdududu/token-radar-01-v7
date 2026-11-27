// Token Radar v7 — entrypoint (plain JavaScript in main.ts; Node 22 runs it
// as-is, no build step, standard library only).
//
// What it does, at runtime, from the sealed snapshot alone:
//   1. Fits the launch-value model (G2+M, v5 params from PLAN-v5.md):
//      launch_value = tvl * mult_cat * (tvl/1e8)^(exp-1) * momentum * maturity
//      with exp the OLS slope log(mcap)~log(tvl) on the 128 tokened
//      protocols, clamped to [0.3280, 0.4001]; mult_cat the category median
//      mcap/tvl shrunk in log space toward the global median (k=2, used
//      only when a category has >= 5 comparables).
//   2. Fits the launch-odds model (A-s2f05): a slope-constrained segmented
//      logistic on age, knots (1y, 4y). The young-segment slope s0 is FIXED
//      to the young-only estimate computed here from the 117 peers aged
//      under 1y (unpenalised logistic y ~ yrs + size + growthc); s1 >= 0;
//      s2 FIXED +0.05. Board odds are the conditional 2-year odds
//      [F(a+2)-F(a)]/[1-F(a)]. No artificial tail floor is applied.
//   3. implied = round-half-even(launch_value * launch_odds); the board is
//      the 198 pre-token protocols above $5M TVL (40/40 watchlist + 158
//      early candidates), ranked by implied value, each with a farm plan
//      priced from its own attributes.
//   4. Writes board.json, the dashboard (with zz-data.js), copies the
//      screenshots, and writes dossier.json via buildDossier.
//
// Determinism: no clock, no randomness, no locale without an explicit
// "en-US", the snapshot is iterated in its given order, and every sort
// has a slug tiebreak. Two runs write identical bytes.

import { readFileSync, writeFileSync, mkdirSync, cpSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-board.ts';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const AS_OF = '2026-11-14';
const AS_OF_DAYS = Math.floor(Date.parse(AS_OF + 'T00:00:00Z') / 86400000);
const REF_TVL = 100000000;

// Value-model parameters (best-mean Kaggle sweep, PLAN-v5.md).
const VALUE = {
  kShrink: 2, momW: 0.3343, momLo: 0.8447, momHi: 1.4457,
  expLo: 0.3280, expHi: 0.4001, minComp: 5, maturity: true,
};

// Odds model (A-s2f05, s2-floor-test.md): knots (1, 4), ridge 1.0.
const KNOT1 = 1.0;
const KNOT2 = 4.0;
const S2_FIXED = 0.05;
const RIDGE = 1.0;
const HORIZON_YEARS = 2.0;

// Board scope: the house rule, generalised (strategy prompt).
const EXCLUDED_CATEGORIES = new Set([
  'Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking',
  'Restaked BTC', 'CEX',
]);
const EXCHANGE_PREFIXES = [
  'Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini',
];
const VERSION_RE = /\s(v\d+(\.\d+)?|\d+\.\d+)\s*$/i;
const VERSION_RE_PEERS = /\s(v\d+|\d+\.\d+)\s*$/i;
const WRAPPED_RE = /\b(wrapped|staked|staking)\b/i;

// Farm economics (stated assumptions; the snapshot cannot verify them).
const TICKET = 5000;
const DROP_SHARE = 0.05;
const HORIZON_WEEKS = 26;
const TBILL = 0.04;
const PLAN_HOURS = 2.5;
const GAS = {
  Ethereum: 6.0, Solana: 0.01, Base: 0.10, Arbitrum: 0.15,
  Optimism: 0.12, Polygon: 0.05, BNB: 0.20, Avalanche: 0.30,
};
const GAS_DEFAULT = 0.50;
const APY = {
  Lending: 0.06, Dexs: 0.10, Yield: 0.08, Derivatives: 0.04,
  CDP: 0.05, Restaking: 0.05, 'Liquid Staking': 0.04,
};
const APY_DEFAULT = 0.05;

// ------------------------------------------------------------------ helpers
function clamp(x, lo, hi) { return x < lo ? lo : x > hi ? hi : x; }

function median(sortedAsc) {
  const n = sortedAsc.length;
  if (n === 0) return NaN;
  const mid = Math.floor(n / 2);
  return n % 2 === 1 ? sortedAsc[mid] : (sortedAsc[mid - 1] + sortedAsc[mid]) / 2;
}

function sortedNumbers(values) {
  return values.slice().sort((a, b) => a - b);
}

// Numpy-style linear-interpolation percentile (the reference preview uses
// numpy.percentile with the default linear method).
function percentileLinear(values, p) {
  const s = sortedNumbers(values);
  const n = s.length;
  if (n === 0) return NaN;
  if (n === 1) return s[0];
  const rank = (p / 100) * (n - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  if (lo === hi) return s[lo];
  return s[lo] + (s[hi] - s[lo]) * (rank - lo);
}

// Python's round(): round-half-to-even. JavaScript's Math.round rounds
// halves up, so a protocol whose implied value lands exactly on .5 would
// differ by a dollar. Implement the banker's rule explicitly.
function roundHalfEven(x) {
  const f = Math.floor(x);
  const diff = x - f;
  if (diff < 0.5) return f;
  if (diff > 0.5) return f + 1;
  return f % 2 === 0 ? f : f + 1;
}

function daysSinceEpoch(dateStr) {
  // listed_at is a plain YYYY-MM-DD date in this snapshot.
  return Math.floor(Date.parse(dateStr + 'T00:00:00Z') / 86400000);
}

function ageDays(listedAt, fallbackDays) {
  if (listedAt === null || listedAt === undefined) return fallbackDays;
  return Math.max(0, AS_OF_DAYS - daysSinceEpoch(listedAt));
}

function fmtInt(n) {
  return Math.round(n).toLocaleString('en-US');
}

function fmtUsd(n) {
  return '$' + fmtInt(n);
}

function fmtPct(x) {
  return (x >= 0 ? '+' : '') + (x * 100).toFixed(1) + '%';
}

function sigmoid(z) {
  const c = clamp(z, -30, 30);
  return 1 / (1 + Math.exp(-c));
}

// Stable log(1 + exp(z)) without overflow.
function log1pexp(z) {
  if (z > 0) return z + Math.log1p(Math.exp(-z));
  return Math.log1p(Math.exp(z));
}

// Small dense linear solve (Gaussian elimination with partial pivoting).
// Returns null when the matrix is numerically singular.
function solveLinear(A, b) {
  const n = b.length;
  const M = A.map((row, i) => row.concat([b[i]]));
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    }
    if (Math.abs(M[piv][col]) < 1e-14) return null;
    if (piv !== col) {
      const tmp = M[piv];
      M[piv] = M[col];
      M[col] = tmp;
    }
    const div = M[col][col];
    for (let r = col + 1; r < n; r++) {
      const factor = M[r][col] / div;
      if (factor === 0) continue;
      for (let c = col; c <= n; c++) M[r][c] -= factor * M[col][c];
    }
  }
  const x = new Array(n).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    let s = M[i][n];
    for (let j = i + 1; j < n; j++) s -= M[i][j] * x[j];
    x[i] = s / M[i][i];
  }
  return x;
}

// ------------------------------------------------------------------ snapshot
function isTokened(p) {
  return p.gecko_id !== null && p.gecko_id !== undefined ||
    p.symbol !== null && p.symbol !== undefined;
}

// Board rule (preview_v5.py): a name ending in a version marker like
// " V2" or " 2.0" is excluded, including dotted versions ("V3.1").
function versionedBoard(name) {
  return VERSION_RE.test(name || '');
}

// Peer rule (odds_v5.py): the narrower version rule. "SparkDEX V3.1" is
// NOT versioned here (v\d+ stops at "V3"), so it stays an odds peer; it
// is tokened, so it never reaches the board either way. The two loaders
// in the reference analysis differ exactly this way, and the runtime
// reproduces both so the fits match the preview to the last digit.
function versionedPeers(name) {
  return VERSION_RE_PEERS.test(name || '');
}

function wrappedName(name) {
  return WRAPPED_RE.test(name || '');
}

function excludedByRule(p, versioned) {
  if (EXCLUDED_CATEGORIES.has(p.category)) return 'category';
  if (versioned(p.name)) return 'version';
  if (wrappedName(p.name)) return 'wrapped';
  for (const prefix of EXCHANGE_PREFIXES) {
    if ((p.name || '').startsWith(prefix)) return 'exchange';
  }
  return null;
}

// ---------------------------------------------------------------- value fit
// Ground truth: tokened protocols with mcap > 0 and tvl > 0.
function fitValueModel(groundTruth) {
  const xs = [];
  const ys = [];
  for (const g of groundTruth) {
    xs.push(Math.log(g.tvl));
    ys.push(Math.log(g.mcap));
  }
  const n = xs.length;
  const xm = xs.reduce((a, b) => a + b, 0) / n;
  const ym = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    num += (xs[i] - xm) * (ys[i] - ym);
    den += (xs[i] - xm) * (xs[i] - xm);
  }
  const expRaw = den > 0 ? num / den : 0;
  const exp = clamp(expRaw, VALUE.expLo, VALUE.expHi);
  const ratios = groundTruth.map((g) => g.mcap / g.tvl);
  const multGlobal = median(sortedNumbers(ratios));
  const byCategory = new Map();
  for (const g of groundTruth) {
    if (!byCategory.has(g.category)) byCategory.set(g.category, []);
    byCategory.get(g.category).push(g.mcap / g.tvl);
  }
  const catStats = new Map();
  for (const [cat, list] of byCategory) {
    catStats.set(cat, { n: list.length, med: median(sortedNumbers(list)) });
  }
  const ages = groundTruth.map((g) => (g.listed === null || g.listed === undefined ? 0 : ageDays(g.listed, 0)));
  const medAge = ages.length ? median(sortedNumbers(ages)) : 677;
  return { expRaw, exp, multGlobal, catStats, medAge };
}

function predictLaunchValue(tvl, category, change7d, listedAt, fit) {
  const stat = fit.catStats.get(category);
  let mult;
  let nCat = 0;
  if (!stat || stat.n < VALUE.minComp) {
    mult = fit.multGlobal;
    nCat = stat ? stat.n : 0;
  } else {
    nCat = stat.n;
    mult = Math.exp(
      (nCat * Math.log(stat.med) + VALUE.kShrink * Math.log(fit.multGlobal)) /
      (nCat + VALUE.kShrink),
    );
  }
  let lv = Math.log(tvl) + Math.log(mult) + (fit.exp - 1) * Math.log(tvl / REF_TVL);
  let mom = 1;
  if (change7d !== null && change7d !== undefined && !Number.isNaN(change7d)) {
    const cchg = clamp(change7d, -60, 120);
    mom = clamp(1 + VALUE.momW * (cchg / 100), VALUE.momLo, VALUE.momHi);
    lv += Math.log(mom);
  }
  let mat = 1;
  if (VALUE.maturity) {
    const age = ageDays(listedAt, fit.medAge);
    mat = 0.8 + (Math.min(age, 1095) / 1095) * 0.2;
    lv += Math.log(mat);
  }
  const launchValue = clamp(Math.exp(lv), 1000000, 100000000000000);
  return { launchValue, mult, nCat, mom, mat };
}

// ---------------------------------------------------------------- odds fit
// Dated eligible peers: listed_at present, passing the peer rule.
function loadPeers(protocols) {
  const peers = [];
  for (const p of protocols) {
    if (!p.listed_at) continue;
    if (excludedByRule(p, versionedPeers)) continue;
    const yrs = Math.max(0, (AS_OF_DAYS - daysSinceEpoch(p.listed_at)) / 365.25);
    peers.push({
      slug: p.slug,
      tvl: p.tvl_usd,
      chg: p.change_7d === null || p.change_7d === undefined ? null : p.change_7d,
      yrs,
      y: isTokened(p) ? 1 : 0,
    });
  }
  return peers;
}

function growthClamped(chg) {
  if (chg === null || chg === undefined || Number.isNaN(chg)) return 0;
  return clamp(chg, -60, 120) / 100;
}

// Segmented age features, knots (1, 4): seg0 = min(age,1),
// seg1 = max(0, min(age,4) - 1), seg2 = max(0, age - 4).
function segFeatures(age, size, growthc) {
  return [
    Math.min(age, KNOT1),
    Math.max(0, Math.min(age, KNOT2) - KNOT1),
    Math.max(0, age - KNOT2),
    size,
    growthc,
  ];
}

function standardize(rows) {
  const d = rows[0].length;
  const mu = new Array(d).fill(0);
  const sd = new Array(d).fill(0);
  for (const r of rows) for (let j = 0; j < d; j++) mu[j] += r[j] / rows.length;
  for (const r of rows) {
    for (let j = 0; j < d; j++) {
      const diff = r[j] - mu[j];
      sd[j] += (diff * diff) / rows.length;
    }
  }
  for (let j = 0; j < d; j++) {
    sd[j] = Math.sqrt(sd[j]);
    if (sd[j] === 0) sd[j] = 1;
  }
  return { mu, sd };
}

function designMatrix(rows, mu, sd) {
  return rows.map((r) => {
    const xs = [1];
    for (let j = 0; j < r.length; j++) xs.push((r[j] - mu[j]) / sd[j]);
    return xs;
  });
}

// Penalised logistic negative log-likelihood (ridge on slopes only) and
// its gradient, for a standardised design matrix.
function penalisedNllGrad(Xd, y, beta, ridge) {
  const n = Xd.length;
  const p = beta.length;
  let nll = 0;
  const grad = new Array(p).fill(0);
  for (let i = 0; i < n; i++) {
    let z = 0;
    for (let j = 0; j < p; j++) z += Xd[i][j] * beta[j];
    const yi = y[i];
    nll -= yi * z - log1pexp(z);
    const pr = sigmoid(z);
    const resid = yi - pr;
    for (let j = 0; j < p; j++) grad[j] -= Xd[i][j] * resid;
  }
  for (let j = 1; j < p; j++) {
    nll += 0.5 * ridge * beta[j] * beta[j];
    grad[j] += ridge * beta[j];
  }
  return { nll, grad };
}

function penalisedHessian(Xd, y, beta, ridge) {
  const n = Xd.length;
  const p = beta.length;
  const H = Array.from({ length: p }, () => new Array(p).fill(0));
  for (let i = 0; i < n; i++) {
    let z = 0;
    for (let j = 0; j < p; j++) z += Xd[i][j] * beta[j];
    const pr = sigmoid(z);
    const w = Math.max(pr * (1 - pr), 1e-6);
    for (let a = 0; a < p; a++) {
      for (let b = 0; b < p; b++) H[a][b] += w * Xd[i][a] * Xd[i][b];
    }
  }
  for (let j = 1; j < p; j++) H[j][j] += ridge;
  return H;
}

// Plain Newton (IRLS) for an unconstrained penalised logistic fit.
// Used for the starting point and for the young-only anchor regression.
function fitLogitNewton(Xd, y, ridge, maxIter) {
  const p = Xd[0].length;
  let beta = new Array(p).fill(0);
  for (let iter = 0; iter < maxIter; iter++) {
    const { grad } = penalisedNllGrad(Xd, y, beta, ridge);
    const H = penalisedHessian(Xd, y, beta, ridge);
    const step = solveLinear(H, grad.map((g) => -g));
    if (!step) break;
    let maxStep = 0;
    for (let j = 0; j < p; j++) maxStep = Math.max(maxStep, Math.abs(step[j]));
    for (let j = 0; j < p; j++) beta[j] += step[j];
    if (maxStep < 1e-10) break;
  }
  return beta;
}

// The young-only anchor: unpenalised logistic y ~ yrs + size + growthc on
// the peers aged under 1y, on RAW features. The slope on yrs is s0.
// Computed here from the snapshot, never hardcoded.
function youngOnlyAnchor(peers) {
  const young = peers.filter((r) => r.yrs < 1.0);
  const Xd = young.map((r) => {
    const size = Math.log(r.tvl / REF_TVL);
    return [1, r.yrs, size, growthClamped(r.chg)];
  });
  const y = young.map((r) => r.y);
  const beta = fitLogitNewton(Xd, y, 0, 200);
  return { anchor: beta[1], n: young.length };
}

// Box-constrained penalised logistic fit by active-set Newton.
// bounds[j] = [lo, hi] in STANDARDISED units, per slope j (0-based over
// the 5 features); the intercept is free. A bound [v, v] fixes a slope.
// The method is exact for this small convex problem: Newton steps on the
// free set, projection onto the box, and KKT release of bound variables
// whose gradient points the wrong way. It is checked against the Python
// L-BFGS-B fit (beta agreement ~1e-9) in the validator.
function fitConstrainedLogit(X, y, boundsStd) {
  const { mu, sd } = standardize(X);
  const Xd = designMatrix(X, mu, sd);
  const p = Xd[0].length; // 1 + 5
  const nFeat = p - 1;

  // Start from the unconstrained IRLS solution, clipped into the box.
  let beta = fitLogitNewton(Xd, y, RIDGE, 100);
  for (let j = 0; j < nFeat; j++) {
    const [lo, hi] = boundsStd[j];
    beta[j + 1] = clamp(beta[j + 1], lo, hi);
  }
  const isFixed = boundsStd.map(([lo, hi]) => lo === hi);
  const active = new Array(nFeat).fill(false);
  for (let j = 0; j < nFeat; j++) {
    if (isFixed[j]) active[j] = true;
    else {
      const [lo, hi] = boundsStd[j];
      if (Math.abs(beta[j + 1] - lo) < 1e-12 || Math.abs(beta[j + 1] - hi) < 1e-12) active[j] = true;
    }
  }

  for (let outer = 0; outer < 200; outer++) {
    const { nll, grad } = penalisedNllGrad(Xd, y, beta, RIDGE);
    const freeIdx = [];
    for (let j = 0; j < nFeat; j++) if (!active[j]) freeIdx.push(j + 1);
    const freeAll = [0].concat(freeIdx);
    const H = penalisedHessian(Xd, y, beta, RIDGE);
    // Newton system on the free set (intercept + free slopes).
    const m = freeAll.length;
    const Hf = Array.from({ length: m }, (_, a) =>
      Array.from({ length: m }, (_, b) => H[freeAll[a]][freeAll[b]]));
    const gf = freeAll.map((j) => grad[j]);
    const step = solveLinear(Hf, gf.map((g) => -g));
    if (!step) break;
    let maxStep = 0;
    for (let a = 0; a < m; a++) maxStep = Math.max(maxStep, Math.abs(step[a]));
    if (maxStep < 1e-11) {
      // Free set converged: check KKT on the bound (non-fixed) slopes.
      let worstJ = -1;
      let worstViol = 0;
      for (let j = 0; j < nFeat; j++) {
        if (isFixed[j] || !active[j]) continue;
        const [lo, hi] = boundsStd[j];
        const g = grad[j + 1];
        // At a lower bound the gradient must be >= 0; at an upper bound <= 0.
        let viol = 0;
        if (Math.abs(beta[j + 1] - lo) < 1e-9 && lo > -Infinity) viol = -g;
        else if (Math.abs(beta[j + 1] - hi) < 1e-9 && hi < Infinity) viol = g;
        if (viol > worstViol + 1e-9) {
          worstViol = viol;
          worstJ = j;
        }
      }
      if (worstJ < 0) break;
      active[worstJ] = false;
      continue;
    }
    // Projected-arc backtracking: largest t keeping the step in the box.
    let tMax = 1;
    for (let a = 0; a < m; a++) {
      const j = freeAll[a] - 1;
      if (j < 0) continue;
      const [lo, hi] = boundsStd[j];
      const d = step[a];
      if (d > 0 && hi < Infinity) tMax = Math.min(tMax, (hi - beta[j + 1]) / d);
      if (d < 0 && lo > -Infinity) tMax = Math.min(tMax, (lo - beta[j + 1]) / d);
    }
    if (!(tMax > 0)) tMax = 0;
    let t = Math.min(1, tMax);
    let accepted = false;
    for (let ls = 0; ls < 60; ls++) {
      const trial = beta.slice();
      for (let a = 0; a < m; a++) {
        const j = freeAll[a] - 1;
        trial[freeAll[a]] = beta[freeAll[a]] + t * step[a];
        if (j >= 0) {
          const [lo, hi] = boundsStd[j];
          trial[freeAll[a]] = clamp(trial[freeAll[a]], lo, hi);
        }
      }
      const { nll: nllTrial } = penalisedNllGrad(Xd, y, trial, RIDGE);
      let dirDeriv = 0;
      for (let a = 0; a < m; a++) dirDeriv += grad[freeAll[a]] * (trial[freeAll[a]] - beta[freeAll[a]]);
      if (nllTrial <= nll + 1e-4 * dirDeriv + 1e-12) {
        beta = trial;
        accepted = true;
        break;
      }
      t /= 2;
      if (t < 1e-14) break;
    }
    if (!accepted) break;
    // Refresh the active set from the new point.
    for (let j = 0; j < nFeat; j++) {
      if (isFixed[j]) continue;
      const [lo, hi] = boundsStd[j];
      if (Math.abs(beta[j + 1] - lo) < 1e-12 || Math.abs(beta[j + 1] - hi) < 1e-12) active[j] = true;
    }
  }
  return { beta, mu, sd };
}

// Logistic CDF at a given age with the fitted model (other features fixed).
function cdfAt(age, size, growthc, beta, mu, sd) {
  const feats = segFeatures(age, size, growthc);
  let z = beta[0];
  for (let j = 0; j < feats.length; j++) z += beta[j + 1] * ((feats[j] - mu[j]) / sd[j]);
  return sigmoid(z);
}

// Conditional 2-year launch odds [F(a+2)-F(a)]/[1-F(a)].
function condOdds(age, size, growthc, beta, mu, sd) {
  const fa = cdfAt(age, size, growthc, beta, mu, sd);
  const fa2 = cdfAt(age + HORIZON_YEARS, size, growthc, beta, mu, sd);
  if (fa >= 1) return 0;
  return (fa2 - fa) / (1 - fa);
}

// ---------------------------------------------------------------- farm plan
function cheapestChain(chains) {
  if (!chains || chains.length === 0) return 'Ethereum';
  let best = chains[0];
  let bestGas = GAS[best] === undefined ? GAS_DEFAULT : GAS[best];
  for (const c of chains) {
    const g = GAS[c] === undefined ? GAS_DEFAULT : GAS[c];
    if (g < bestGas) {
      best = c;
      bestGas = g;
    }
  }
  return best;
}

function farmEconomics(implied, tvl, category, chains) {
  const farmCap = 0.1 * tvl;
  const share = farmCap > 0 ? TICKET / farmCap : 0;
  const gross = implied * DROP_SHARE * share;
  const apy = APY[category] === undefined ? APY_DEFAULT : APY[category];
  const yld = TICKET * apy * (HORIZON_WEEKS / 52);
  const forgone = TICKET * TBILL * (HORIZON_WEEKS / 52);
  const route = cheapestChain(chains);
  const gas = GAS[route] === undefined ? GAS_DEFAULT : GAS[route];
  const bridge = route === 'Ethereum' ? 0 : 3;
  const fees = bridge + 7 * gas;
  const net = gross - fees - forgone;
  const netPerHour = net / PLAN_HOURS;
  const verdict = netPerHour >= 25 ? 'FARM' : netPerHour > 0 ? 'MARGINAL' : 'SKIP';
  const rate = farmCap > 0 ? (implied * DROP_SHARE) / farmCap - TBILL * (HORIZON_WEEKS / 52) : 0;
  const paysFrom = rate > 0 ? fees / rate : null;
  return {
    gross, yield: yld, fees, forgone, net, netPerHour,
    verdict, paysFrom, apy, routeChain: route, gas, bridge,
  };
}

function verdictReason(row, econ) {
  const momPct = row.change_7d === null || row.change_7d === undefined
    ? null : row.change_7d;
  if (row.verdict === 'FARM') {
    if (momPct !== null && momPct >= 20) {
      return `TVL is up ${momPct.toFixed(1)}% in 7 days and the model prices a ${fmtPct(row.launch_odds)} launch chance in 2 years, so a $${fmtInt(TICKET)} ticket expects about ${fmtUsd(econ.gross)} of airdrop value`;
    }
    if (row.launch_odds >= 0.7) {
      return `launch odds of ${fmtPct(row.launch_odds)} within 2 years on a ${fmtUsd(row.launch_value)} launch value put the expected airdrop at about ${fmtUsd(econ.gross)} for a $${fmtInt(TICKET)} ticket`;
    }
    return `a ${fmtUsd(row.implied_value_usd)} implied value against only ${fmtUsd(econ.fees)} of fees and ${fmtUsd(econ.forgone)} of forgone T-bill yield leaves ${fmtUsd(econ.net)} net, or ${fmtUsd(econ.netPerHour)} per active hour`;
  }
  if (row.verdict === 'MARGINAL') {
    return `the expected airdrop of about ${fmtUsd(econ.gross)} barely clears ${fmtUsd(econ.fees)} of fees and ${fmtUsd(econ.forgone)} of forgone yield, netting ${fmtUsd(econ.net)} — positive, but thin at ${fmtUsd(econ.netPerHour)} per hour`;
  }
  if (econ.paysFrom !== null) {
    return `the expected airdrop of about ${fmtUsd(econ.gross)} does not cover ${fmtUsd(econ.fees)} of fees and ${fmtUsd(econ.forgone)} of forgone yield at a $${fmtInt(TICKET)} ticket; the bet only pays from a $${fmtInt(econ.paysFrom)} ticket`;
  }
  return `the expected airdrop of about ${fmtUsd(econ.gross)} does not cover ${fmtUsd(econ.fees)} of fees and ${fmtUsd(econ.forgone)} of forgone yield, and the launch bet never pays at the 5% drop share, however large the ticket`;
}

function categoryActions(row, econ) {
  const name = row.name;
  const route = econ.routeChain;
  const gas = econ.gas.toFixed(2).replace(/\.00$/, '');
  const cat = row.category;
  if (cat === 'Lending') {
    return [
      `Supply $2,500 USDC into ${name}'s lending market on ${route} (gas ~$${gas}, ~1 min). Supply is the core usage an airdrop snapshot is most likely to count, and it starts earning yield at once.`,
      `Borrow $1,000 in a stablecoin against the supply and loop it back once (gas ~$${gas}, ~2 min). Keep loan-to-value below 60% so a price swing cannot liquidate the position; the loop roughly doubles the counted activity.`,
    ];
  }
  if (cat === 'Dexs') {
    return [
      `Add $2,500 of liquidity to ${name}'s main USDC pair on ${route}, both sides, in a tight range (gas ~$${gas}, ~2 min). A concentrated position earns fees and registers as a real liquidity provider.`,
      `Swap $250 through the pool once a week for four weeks (gas ~$${gas} per swap, ~1 min each). Steady taker volume across weeks reads as a genuine user, not a one-day sybil pattern.`,
    ];
  }
  if (cat === 'Derivatives') {
    return [
      `Open a $500 test position on ${name}'s perpetual market on ${route} (gas ~$${gas}, ~1 min). Trade small first: perps punish size, and the airdrop counts activity, not leverage.`,
      `Scale the position to $2,000 only after the first week if funding stays calm (gas ~$${gas}, ~2 min). Close it before any volatile event rather than holding through a liquidation cascade.`,
    ];
  }
  if (cat === 'Yield') {
    return [
      `Deposit $2,500 USDC into the ${name} vault on ${route} (gas ~$${gas}, ~1 min). The vault is the protocol's core product, so the deposit is the activity most likely to be snapshot-weighted.`,
      `Restake the vault yield weekly for four weeks (gas ~$${gas} per restake, ~1 min each). Compounding keeps the position active across the whole snapshot window instead of a single deposit.`,
    ];
  }
  if (cat === 'CDP') {
    return [
      `Lock $2,500 of collateral in ${name} on ${route} and mint $1,000 of its stablecoin (gas ~$${gas}, ~2 min). Keep the collateral ratio above 200% so a dip cannot trigger a liquidation.`,
      `Use the minted stablecoin in the protocol's own savings module for the rest of the horizon (gas ~$${gas}, ~1 min). Redeeming it later closes the loop cleanly.`,
    ];
  }
  if (cat === 'Restaking') {
    return [
      `Restake $2,500 of staked ETH through ${name} on ${route} (gas ~$${gas}, ~1 min). Restaking is the protocol's core action and the one an airdrop would weight most.`,
      `Delegate to a second operator in week 3 with a further $500 (gas ~$${gas}, ~1 min). A second delegation diversifies operator risk and adds a distinct on-chain event.`,
    ];
  }
  return [
    `Use ${name} on ${route} with $2,500 of volume across two separate weeks (gas ~$${gas} per interaction, ~1 min each). Two dated interactions beat one large one for snapshot purposes.`,
    `Repeat the protocol's core action once more in week 3 with a further $500 (gas ~$${gas}, ~1 min). The repeat shows continued usage rather than a single-day farm-and-leave.`,
  ];
}

function buildFarmSteps(row, econ) {
  const route = econ.routeChain;
  const gas = econ.gas.toFixed(2).replace(/\.00$/, '');
  const steps = [];
  steps.push(
    `VERDICT: ${row.verdict} — ${verdictReason(row, econ)}. ` +
    `Ticket $${fmtInt(TICKET)}, 5% drop share, 26-week horizon.`,
  );
  if (route === 'Ethereum') {
    steps.push(
      `No bridge needed — farm on Ethereum itself (gas ~$${gas} per transaction, ~1 min per confirmation). Keep about $50 of ETH aside so gas never strands the position.`,
    );
  } else {
    steps.push(
      `Bridge $${fmtInt(TICKET)} USDC from Ethereum to ${route} using the official bridge (gas ~$3, ~15 min). Keep about $5 of the ${route} native token aside for gas.`,
    );
  }
  for (const s of categoryActions(row, econ)) steps.push(s);
  steps.push(
    `Hold the position for the full 26-week horizon. At a 5% drop share the expected airdrop is worth about ${fmtUsd(econ.gross)}; the position also earns about ${fmtUsd(econ.yield)} of yield at ${(econ.apy * 100).toFixed(0)}% APY whether or not a token launches.`,
  );
  steps.push(
    `If the token launches, claim the airdrop through the official claim page and sell half at once (gas ~$${gas}, ~5 min). Unwind the farm in the same session. Risk: the drop share and the listing price are both unknowable in advance, so treat the $${fmtInt(TICKET)} as capital at risk.`,
  );
  for (const s of steps) {
    const t = s.trim();
    if (t.length < 20 || t.length > 600) {
      throw new Error(`farm step out of 20-600 chars (${t.length}): ${t.slice(0, 80)}`);
    }
  }
  if (steps.length < 3 || steps.length > 12) {
    throw new Error(`farm step count out of range: ${steps.length}`);
  }
  return steps;
}

// ------------------------------------------------------------------- output
function parseArgs(argv) {
  const out = { input: '/input/snapshot.json', output: process.env.MAKEFUN_OUTPUT_DIR || '/output' };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--input' && argv[i + 1]) out.input = argv[++i];
    else if (argv[i] === '--output' && argv[i + 1]) out.output = argv[++i];
  }
  return out;
}

function main() {
  const args = parseArgs(process.argv);
  const snapshot = JSON.parse(readFileSync(args.input, 'utf8'));
  const protocols = snapshot.protocols;
  const watchlist = new Set(snapshot.watchlist);

  // ---- accounting (tokened first, then exclusions among pre-token)
  let nTokened = 0;
  let nCat = 0;
  let nVer = 0;
  let nWrap = 0;
  let nExch = 0;
  const boardProtocols = [];
  for (const p of protocols) {
    if (isTokened(p)) {
      nTokened++;
      continue;
    }
    const reason = excludedByRule(p, versionedBoard);
    if (reason === 'category') nCat++;
    else if (reason === 'version') nVer++;
    else if (reason === 'wrapped') nWrap++;
    else if (reason === 'exchange') nExch++;
    else boardProtocols.push(p);
  }
  const accounting = {
    board: boardProtocols.length, tokened: nTokened, cat: nCat,
    version: nVer, wrapped: nWrap, exchange: nExch,
  };
  const total = accounting.board + accounting.tokened + accounting.cat +
    accounting.version + accounting.wrapped + accounting.exchange;
  if (total !== protocols.length) throw new Error(`accounting mismatch: ${total} vs ${protocols.length}`);

  // ---- value fit on the 128 tokened protocols with mcap and tvl
  const groundTruth = [];
  for (const p of protocols) {
    if (isTokened(p) && p.mcap_usd && p.mcap_usd > 0 && p.tvl_usd && p.tvl_usd > 0) {
      groundTruth.push({
        tvl: p.tvl_usd, mcap: p.mcap_usd, category: p.category, listed: p.listed_at,
      });
    }
  }
  const valueFit = fitValueModel(groundTruth);

  // ---- odds fit on the dated eligible peers
  const peers = loadPeers(protocols);
  const medPeerAgeDays = median(sortedNumbers(peers.map((r) => r.yrs * 365.25)));
  const { anchor, n: nYoung } = youngOnlyAnchor(peers);
  const X = peers.map((r) => segFeatures(
    r.yrs, Math.log(r.tvl / REF_TVL), growthClamped(r.chg),
  ));
  const y = peers.map((r) => r.y);
  const { mu, sd } = standardize(X);
  const boundsStd = [
    [anchor * sd[0], anchor * sd[0]], // s0 fixed to the young-only anchor
    [0, Infinity],                    // s1 >= 0
    [S2_FIXED * sd[2], S2_FIXED * sd[2]], // s2 fixed +0.05
    [-Infinity, Infinity],            // size
    [-Infinity, Infinity],            // growthc
  ];
  const { beta } = fitConstrainedLogit(X, y, boundsStd);
  const rawSlopes = [];
  for (let j = 0; j < 5; j++) rawSlopes.push(beta[j + 1] / sd[j]);

  // ---- board
  const rows = [];
  for (const p of boardProtocols) {
    const v = predictLaunchValue(p.tvl_usd, p.category, p.change_7d, p.listed_at, valueFit);
    const yrs = ageDays(p.listed_at, medPeerAgeDays) / 365.25;
    const size = Math.log(p.tvl_usd / REF_TVL);
    const gc = growthClamped(p.change_7d);
    const odds = condOdds(yrs, size, gc, beta, mu, sd);
    const implied = roundHalfEven(v.launchValue * odds);
    rows.push({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains || [],
      tvl_usd: p.tvl_usd,
      change_7d: p.change_7d === undefined ? null : p.change_7d,
      listed_at: p.listed_at === undefined ? null : p.listed_at,
      age_days: ageDays(p.listed_at, medPeerAgeDays),
      launch_value: v.launchValue,
      mult: v.mult,
      mult_n: v.nCat,
      momentum: v.mom,
      maturity: v.mat,
      launch_odds: odds,
      implied,
      watchlist: watchlist.has(p.slug),
    });
  }
  rows.sort((a, b) => (b.implied - a.implied) || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  for (let i = 0; i < rows.length; i++) rows[i].rank = i + 1;
  for (const r of rows) {
    const econ = farmEconomics(r.implied, r.tvl_usd, r.category, r.chains);
    r.verdict = econ.verdict;
    r.net_per_hour = econ.netPerHour;
    r.net = econ.net;
    r.gross_drop = econ.gross;
    r.yield_usd = econ.yield;
    r.fees_usd = econ.fees;
    r.forgone_usd = econ.forgone;
    r.pays_from = econ.paysFrom === null ? null : Math.round(econ.paysFrom);
    r.apy = econ.apy;
    r.route_chain = econ.routeChain;
    r.farm_steps = buildFarmSteps(
      { ...r, implied_value_usd: r.implied, launch_value: r.launch_value, launch_odds: r.launch_odds },
      econ,
    );
    r.implied_value_usd = r.implied;
  }
  const watchCovered = rows.filter((r) => r.watchlist).length;
  if (watchCovered !== 40) throw new Error(`watchlist coverage ${watchCovered}/40`);
  if (rows.length < 100 || rows.length > 4000) throw new Error(`board size ${rows.length}`);

  // ---- dashboard data (single minified line, sorts last in the dossier)
  const oddsArr = rows.map((r) => r.launch_odds);
  const impliedArr = rows.map((r) => r.implied);
  const verdictCounts = { FARM: 0, MARGINAL: 0, SKIP: 0 };
  for (const r of rows) verdictCounts[r.verdict]++;
  const data = {
    meta: {
      title: 'Token Radar v7',
      asOf: AS_OF,
      rows: rows.length,
      watchlistCovered: watchCovered,
      accounting,
      valueFit: {
        expRaw: valueFit.expRaw, exp: valueFit.exp,
        multGlobal: valueFit.multGlobal, medAgeDays: valueFit.medAge,
      },
      oddsFit: {
        anchor, anchorN: nYoung, s2Fixed: S2_FIXED,
        rawSlopes, beta: beta.slice(), featureMean: mu.slice(), featureSd: sd.slice(),
        medPeerAgeDays,
      },
      boardOdds: {
        min: Math.min(...oddsArr),
        p25: percentileLinear(oddsArr, 25),
        median: percentileLinear(oddsArr, 50),
        p75: percentileLinear(oddsArr, 75),
        max: Math.max(...oddsArr),
        iqr: percentileLinear(oddsArr, 75) - percentileLinear(oddsArr, 25),
        zeroRows: oddsArr.filter((o) => o === 0).length,
        negativeRows: oddsArr.filter((o) => o < 0).length,
      },
      implied: {
        top: impliedArr[0],
        median: Math.round(percentileLinear(impliedArr, 50)),
        total: impliedArr.reduce((a, b) => a + b, 0),
      },
      verdicts: verdictCounts,
      ticket: TICKET, dropShare: DROP_SHARE, horizonWeeks: HORIZON_WEEKS,
      concordanceNote: 'GT concordance vs actual mcap: v7 0.616 vs v5 0.667 (delta -0.052). The concordance gate is stated as failed, openly: steep odds re-rank young rows by age in ways realised market caps do not follow, and no small positive s2 floor recovers it without breaking the blind test. The blind Brier test, the only out-of-time odds evidence, favours this model (mean 0.2297 vs 0.2416 for the flat odds).',
    },
    rows,
  };

  // ---- write outputs (never delete the output directory)
  const outDir = args.output;
  mkdirSync(join(outDir, 'dashboard'), { recursive: true });
  mkdirSync(join(outDir, 'screenshots'), { recursive: true });
  writeFileSync(join(outDir, 'board.json'), JSON.stringify({ rows }, null, 1) + '\n', 'utf8');
  writeFileSync(
    join(outDir, 'dashboard', 'zz-data.js'),
    'window.TOKEN_RADAR_DATA=' + JSON.stringify(data) + ';\n',
    'utf8',
  );
  for (const f of ['index.html', 'app.css', 'app.js']) {
    cpSync(join(SCRIPT_DIR, 'dashboard', f), join(outDir, 'dashboard', f));
  }
  for (const f of ['1-board.png', '2-detail.png', '3-filtered.png']) {
    const src = join(SCRIPT_DIR, 'screenshots', f);
    if (existsSync(src)) cpSync(src, join(outDir, 'screenshots', f));
  }
  writeFileSync(join(outDir, 'dossier.json'), buildDossier(outDir, { text_max_bytes: 65536 }), 'utf8');

  console.log(`board rows: ${rows.length} (watchlist ${watchCovered}/40)`);
  console.log(`accounting: ${accounting.board}+${accounting.tokened}+${accounting.cat}+${accounting.version}+${accounting.wrapped}+${accounting.exchange} = ${total}`);
  console.log(`value fit: exp_raw=${valueFit.expRaw.toFixed(4)} exp=${valueFit.exp.toFixed(4)} mult_global=${valueFit.multGlobal.toFixed(4)} med_age=${valueFit.medAge.toFixed(1)}d`);
  console.log(`anchor: s0=${anchor.toFixed(4)} (n=${nYoung})`);
  console.log(`odds raw slopes: [${rawSlopes.map((s) => s.toFixed(4)).join(', ')}]`);
  console.log(`board odds: min=${data.meta.boardOdds.min.toFixed(4)} IQR=${data.meta.boardOdds.iqr.toFixed(4)} zero=${data.meta.boardOdds.zeroRows} negative=${data.meta.boardOdds.negativeRows}`);
  console.log(`top 5: ${rows.slice(0, 5).map((r) => `${r.slug} $${fmtInt(r.implied)}`).join(' / ')}`);
  console.log(`verdicts: FARM ${verdictCounts.FARM} / MARGINAL ${verdictCounts.MARGINAL} / SKIP ${verdictCounts.SKIP}`);
}

main();
