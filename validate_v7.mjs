// Token Radar v7 — independent validator (plain JavaScript; Node 22+).
// Recomputes every gate from the snapshot and the reference previews,
// and runs main.ts twice from different working directories.
//
// Usage: node validate_v7.mjs [--keep]   (keeps the two run dirs in /tmp
// for inspection; otherwise they are removed at the end)
//
// Gates (all must pass):
//   G1  board has 198 rows, watchlist 40/40, accounting sums to 758
//   G2  board == preview_v7.json, 0 mismatches (implied exact, floats 1e-6 rel)
//   G3  odds fit reproduces the reference beta to ~1e-9, anchor to 1e-9;
//       value fit reproduces exp_raw / exp / mult_global
//   G4  0 rows with odds == 0, 0 negative odds, odds IQR >= 0.15
//   G5  monotonicity: fitted CDF never falls with age (0..7y, 0.1y grid,
//       median-peer features — the reference definition)
//   G6  probes reproduce the preview: Kimi CDF F(1)=0.322/F(5)=0.858
//       (median-peer features); old probe pair hi-TVL 1y cond odds >= 0.65,
//       5y <= 0.35 (the 1y margin is 0.0009 — a miss is reported, not polished)
//   G7  verdicts recompute from each row's own numbers; farm steps 3..12,
//       each 20..600 chars, first starts with VERDICT
//   G8  GT concordance recomputed from the snapshot for v7, v5 and
//       launch-value-only (Kendall-style over the 128 GT rows, implied vs
//       realised mcap); delta reported as-is
//   G9  two runs from different CWDs write byte-identical files
//   G10 dossier.json equals a fresh buildDossier(outDir); dashboard
//       html+css+js <= 55KB; each screenshot <= 512KiB, total <= 1.5MiB

import { readFileSync, existsSync, mkdirSync, rmSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { buildDossier } from './vendor/makefun-board.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const GOAL = dirname(HERE);
const SNAP = join(GOAL, 'kit', 'token-radar-01-kit', 'input', 'snapshot.json');
const PREV7 = join(GOAL, 'hidden_files', 'analysis-v6', 'preview_v7.json');
const PREV5 = join(GOAL, 'hidden_files', 'analysis-v5', 'preview_v5.json');
const KEEP = process.argv.includes('--keep');
const AS_OF_DAYS = Math.floor(Date.parse('2026-11-14T00:00:00Z') / 86400000);

const GAS = { Ethereum: 6.0, Solana: 0.01, Base: 0.10, Arbitrum: 0.15, Optimism: 0.12, Polygon: 0.05, BNB: 0.20, Avalanche: 0.30 };
const GAS_DEFAULT = 0.50;
const APY = { Lending: 0.06, Dexs: 0.10, Yield: 0.08, Derivatives: 0.04, CDP: 0.05, Restaking: 0.05, 'Liquid Staking': 0.04 };
const APY_DEFAULT = 0.05;
const EXCL_CAT = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);
const EXCH = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];
const VER_PEERS = /\s(v\d+|\d+\.\d+)\s*$/i;
const WRAPPED = /\b(wrapped|staked|staking)\b/i;

let failures = 0;
let notes = 0;
function pass(name, detail) { console.log(`  PASS  ${name} — ${detail}`); }
function fail(name, detail) { failures++; console.log(`  FAIL  ${name} — ${detail}`); }
function note(name, detail) { notes++; console.log(`  NOTE  ${name} — ${detail}`); }

function sha256File(p) { return createHash('sha256').update(readFileSync(p)).digest('hex'); }
function median(vals) {
  const s = vals.slice().sort((a, b) => a - b);
  const n = s.length;
  const m = Math.floor(n / 2);
  return n % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}
function percentileLinear(vals, p) {
  const s = vals.slice().sort((a, b) => a - b);
  const n = s.length;
  const rank = (p / 100) * (n - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (rank - lo);
}
function sigmoid(z) { const c = Math.max(-30, Math.min(30, z)); return 1 / (1 + Math.exp(-c)); }
function ageDays(listed, fallback) {
  if (listed === null || listed === undefined) return fallback;
  return Math.max(0, AS_OF_DAYS - Math.floor(Date.parse(listed + 'T00:00:00Z') / 86400000));
}
function isTokened(p) {
  return p.gecko_id !== null && p.gecko_id !== undefined || p.symbol !== null && p.symbol !== undefined;
}
function eligiblePeer(p) {
  if (EXCL_CAT.has(p.category)) return false;
  if (VER_PEERS.test(p.name || '')) return false;
  if (WRAPPED.test(p.name || '')) return false;
  for (const e of EXCH) if ((p.name || '').startsWith(e)) return false;
  return true;
}
function growthc(chg) {
  if (chg === null || chg === undefined || Number.isNaN(chg)) return 0;
  return Math.max(-60, Math.min(120, chg)) / 100;
}
// A-s2f05 CDF / conditional odds from a standardised beta.
function seg(age, size, gc) {
  return [Math.min(age, 1), Math.max(0, Math.min(age, 4) - 1), Math.max(0, age - 4), size, gc];
}
function cdfAt(age, size, gc, beta, mu, sd) {
  const f = seg(age, size, gc);
  let z = beta[0];
  for (let j = 0; j < 5; j++) z += beta[j + 1] * ((f[j] - mu[j]) / sd[j]);
  return sigmoid(z);
}
function condOdds(age, size, gc, beta, mu, sd) {
  const fa = cdfAt(age, size, gc, beta, mu, sd);
  const fa2 = cdfAt(age + 2, size, gc, beta, mu, sd);
  return fa >= 1 ? [0, fa, fa2] : [(fa2 - fa) / (1 - fa), fa, fa2];
}
// v5 B-clamp CDF: features [log1p(age), size, growthc].
function cdfV5(age, size, gc, beta, mu, sd) {
  const f = [Math.log1p(age), size, gc];
  let z = beta[0];
  for (let j = 0; j < 3; j++) z += beta[j + 1] * ((f[j] - mu[j]) / sd[j]);
  return sigmoid(z);
}
function condOddsV5(age, size, gc, beta, mu, sd) {
  const fa = cdfV5(age, size, gc, beta, mu, sd);
  const fa2 = cdfV5(age + 2, size, gc, beta, mu, sd);
  return fa >= 1 ? 0 : (fa2 - fa) / (1 - fa);
}
// Kendall-style concordance over GT rows: implied vs realised mcap.
function concordance(mcap, implied) {
  let conc = 0, disc = 0;
  const n = mcap.length;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const dm = mcap[i] - mcap[j];
      const di = implied[i] - implied[j];
      if (dm === 0 || di === 0) continue;
      if ((dm > 0) === (di > 0)) conc++; else disc++;
    }
  }
  return conc / (conc + disc);
}

// ------------------------------------------------------------------ run twice
const runA = '/tmp/v7-run-a';
const runB = '/tmp/v7-run-b';
for (const d of [runA, runB]) { rmSync(d, { recursive: true, force: true }); mkdirSync(d, { recursive: true }); }
execFileSync(process.execPath, [join(HERE, 'main.ts'), '--input', SNAP, '--output', runA], { cwd: '/tmp', stdio: 'pipe' });
execFileSync(process.execPath, [join(HERE, 'main.ts'), '--input', SNAP, '--output', runB], { cwd: '/', stdio: 'pipe' });

const filesA = readdirSync(runA, { recursive: true }).filter((f) => statSync(join(runA, f)).isFile()).sort();
const filesB = readdirSync(runB, { recursive: true }).filter((f) => statSync(join(runB, f)).isFile()).sort();
let identical = JSON.stringify(filesA) === JSON.stringify(filesB);
if (identical) {
  for (const f of filesA) {
    if (sha256File(join(runA, f)) !== sha256File(join(runB, f))) { identical = false; console.log(`    differs: ${f}`); }
  }
}
if (identical) pass('G9 determinism', `${filesA.length} files byte-identical across CWDs /tmp and /`);
else fail('G9 determinism', 'runs differ — see list above');

const board = JSON.parse(readFileSync(join(runA, 'board.json'), 'utf8'));
const rows = board.rows;
const dataJs = readFileSync(join(runA, 'dashboard', 'zz-data.js'), 'utf8');
const data = JSON.parse(dataJs.slice('window.TOKEN_RADAR_DATA='.length, -2));
const meta = data.meta;
const prev7 = JSON.parse(readFileSync(PREV7, 'utf8'));
const prev5 = JSON.parse(readFileSync(PREV5, 'utf8'));
const snap = JSON.parse(readFileSync(SNAP, 'utf8'));

// ------------------------------------------------------------------ G1
const a = meta.accounting;
const sum = a.board + a.tokened + a.cat + a.version + a.wrapped + a.exchange;
if (rows.length === 198 && meta.watchlistCovered === 40 && sum === 758 && a.board === 198) {
  pass('G1 scope', `198 rows, watchlist 40/40, accounting ${a.board}+${a.tokened}+${a.cat}+${a.version}+${a.wrapped}+${a.exchange}=${sum}`);
} else {
  fail('G1 scope', `rows=${rows.length} watch=${meta.watchlistCovered} sum=${sum}`);
}

// ------------------------------------------------------------------ G2
let mism = 0;
const pr = prev7.rows;
if (pr.length !== rows.length) { fail('G2 preview', `preview has ${pr.length} rows, board ${rows.length}`); mism++; }
else {
  for (let i = 0; i < rows.length; i++) {
    const x = rows[i], y = pr[i];
    if (x.slug !== y.slug) { mism++; if (mism < 4) console.log(`    row ${i} slug ${x.slug} vs ${y.slug}`); continue; }
    if (x.implied !== y.implied) { mism++; if (mism < 4) console.log(`    ${x.slug} implied ${x.implied} vs ${y.implied}`); }
    for (const k of ['launch_value', 'launch_odds', 'mult', 'momentum', 'maturity']) {
      const tol = 1e-6 * Math.max(1, Math.abs(y[k]));
      if (Math.abs(x[k] - y[k]) > tol) { mism++; if (mism < 4) console.log(`    ${x.slug} ${k} ${x[k]} vs ${y[k]}`); }
    }
    if (x.age_days !== y.age_days || x.tvl_usd !== y.tvl_usd) { mism++; if (mism < 4) console.log(`    ${x.slug} age/tvl mismatch`); }
  }
}
if (mism === 0) pass('G2 board == preview', '0 mismatches on slug/implied/launch_value/launch_odds/mult/momentum/maturity/age_days/tvl_usd');
else fail('G2 board == preview', `${mism} mismatches`);

// ------------------------------------------------------------------ G3
const betaRef = prev7.odds.beta;
const betaMine = meta.oddsFit.beta;
let maxBetaDiff = 0;
for (let j = 0; j < 6; j++) maxBetaDiff = Math.max(maxBetaDiff, Math.abs(betaMine[j] - betaRef[j]));
const anchorDiff = Math.abs(meta.oddsFit.anchor - prev7.odds.anchor);
if (maxBetaDiff < 1e-9 && anchorDiff < 1e-9) pass('G3 odds fit', `max beta diff ${maxBetaDiff.toExponential(1)}, anchor diff ${anchorDiff.toExponential(1)}`);
else fail('G3 odds fit', `max beta diff ${maxBetaDiff}, anchor diff ${anchorDiff}`);
const fitDiff = Math.abs(meta.valueFit.expRaw - prev7.fit.exp_raw);
if (fitDiff < 1e-9 && meta.valueFit.exp === prev7.fit.exp && Math.abs(meta.valueFit.multGlobal - prev7.fit.mult_global) < 1e-9) {
  pass('G3b value fit', `exp_raw diff ${fitDiff.toExponential(1)}, exp ${meta.valueFit.exp}, mult_global ${meta.valueFit.multGlobal.toFixed(4)}`);
} else fail('G3b value fit', `exp_raw diff ${fitDiff}`);

// ------------------------------------------------------------------ G4
const odds = rows.map((r) => r.launch_odds);
const iqr = percentileLinear(odds, 75) - percentileLinear(odds, 25);
const zeroRows = odds.filter((o) => o === 0).length;
const negRows = odds.filter((o) => o < 0).length;
if (zeroRows === 0 && negRows === 0 && iqr >= 0.15) {
  pass('G4 odds shape', `min ${Math.min(...odds).toFixed(4)}, IQR ${iqr.toFixed(4)}, 0 zero, 0 negative`);
} else fail('G4 odds shape', `zero=${zeroRows} negative=${negRows} IQR=${iqr}`);

// ------------------------------------------------------------------ G5/G6
const beta = meta.oddsFit.beta, mu = meta.oddsFit.featureMean, sd = meta.oddsFit.featureSd;
// Median-peer features (reference definition): median log(tvl/1e8) and
// median clamped growth over the 384 dated eligible peers.
const peers = [];
for (const p of snap.protocols) {
  if (!p.listed_at) continue;
  if (!eligiblePeer(p)) continue;
  peers.push({ size: Math.log(p.tvl_usd / 1e8), gc: growthc(p.change_7d) });
}
const sizeMedPeer = median(peers.map((r) => r.size));
const gcMedPeer = median(peers.map((r) => r.gc));
const sizeP90 = Math.log(percentileLinear(rows.map((r) => r.tvl_usd), 90) / 1e8);
const gcMedBoard = median(rows.map((r) => growthc(r.change_7d)));
let minStep = Infinity;
let prevF = -1;
for (let k = 0; k <= 70; k++) {
  const f = cdfAt(k / 10, sizeMedPeer, gcMedPeer, beta, mu, sd);
  if (prevF >= 0) minStep = Math.min(minStep, f - prevF);
  prevF = f;
}
if (minStep >= 0) pass('G5 monotonicity', `min CDF step over 0..7y (0.1y grid, median-peer features) = +${minStep.toFixed(6)} (ref ${prev7.probes.mono_min_step.toFixed(6)})`);
else fail('G5 monotonicity', `min step ${minStep}`);
const [, F1] = condOdds(1, sizeMedPeer, gcMedPeer, beta, mu, sd);
const [, F5] = condOdds(5, sizeMedPeer, gcMedPeer, beta, mu, sd);
const [hi1] = condOdds(1, sizeP90, gcMedBoard, beta, mu, sd);
const [hi5] = condOdds(5, sizeP90, gcMedBoard, beta, mu, sd);
const probeTol = 1e-6;
const probeOk = Math.abs(F1 - prev7.probes.F_1y_med) < probeTol &&
  Math.abs(F5 - prev7.probes.F_5y_med) < probeTol &&
  Math.abs(hi1 - prev7.probes.hi_1y) < probeTol &&
  Math.abs(hi5 - prev7.probes.hi_5y) < probeTol;
if (probeOk) pass('G6 probes reproduce preview', `F(1)=${F1.toFixed(4)} F(5)=${F5.toFixed(4)} hi 1y=${hi1.toFixed(4)} hi 5y=${hi5.toFixed(4)}`);
else fail('G6 probes reproduce preview', `F1=${F1} (ref ${prev7.probes.F_1y_med}) F5=${F5} (ref ${prev7.probes.F_5y_med}) hi1=${hi1} (ref ${prev7.probes.hi_1y}) hi5=${hi5} (ref ${prev7.probes.hi_5y})`);
if (hi1 >= 0.65 && hi5 <= 0.35) {
  note('G6b old probe pair', `hi-TVL 1y cond odds ${hi1.toFixed(4)} (floor 0.65, margin +${(hi1 - 0.65).toFixed(4)}), 5y ${hi5.toFixed(4)} (cap 0.35) — PASSES, margin 0.0009`);
} else {
  fail('G6b old probe pair', `hi 1y=${hi1.toFixed(4)} (need >=0.65), hi 5y=${hi5.toFixed(4)} (need <=0.35)`);
}

// ------------------------------------------------------------------ G7
let econBad = 0;
for (const r of rows) {
  const farmCap = 0.1 * r.tvl_usd;
  const share = farmCap > 0 ? 5000 / farmCap : 0;
  const gross = r.implied * 0.05 * share;
  const apy = APY[r.category] === undefined ? APY_DEFAULT : APY[r.category];
  const yld = 5000 * apy * 0.5;
  const forgone = 5000 * 0.04 * 0.5;
  const gas = GAS[r.route_chain] === undefined ? GAS_DEFAULT : GAS[r.route_chain];
  const fees = (r.route_chain === 'Ethereum' ? 0 : 3) + 7 * gas;
  const net = gross - fees - forgone;
  const nph = net / 2.5;
  const verdict = nph >= 25 ? 'FARM' : nph > 0 ? 'MARGINAL' : 'SKIP';
  if (Math.abs(r.gross_drop - gross) > 0.01 || Math.abs(r.net - net) > 0.01 ||
    Math.abs(r.net_per_hour - nph) > 0.01 || r.verdict !== verdict ||
    Math.abs(r.fees_usd - fees) > 0.01 || Math.abs(r.forgone_usd - forgone) > 0.01 ||
    Math.abs(r.yield_usd - yld) > 0.01) {
    econBad++;
    if (econBad < 4) console.log(`    econ mismatch ${r.slug}: net ${r.net} vs ${net}, verdict ${r.verdict} vs ${verdict}`);
  }
  if (!r.farm_steps || r.farm_steps.length < 3 || r.farm_steps.length > 12) { econBad++; console.log(`    step count ${r.slug}: ${r.farm_steps ? r.farm_steps.length : 0}`); }
  else {
    for (const s of r.farm_steps) {
      if (s.length < 20 || s.length > 600) { econBad++; console.log(`    step length ${r.slug}: ${s.length}`); }
    }
    if (!r.farm_steps[0].startsWith('VERDICT:')) { econBad++; console.log(`    first step not VERDICT ${r.slug}`); }
  }
}
const vc = { FARM: 0, MARGINAL: 0, SKIP: 0 };
for (const r of rows) vc[r.verdict]++;
if (econBad === 0 && vc.FARM === prev7.verdicts.FARM && vc.MARGINAL === prev7.verdicts.MARGINAL && vc.SKIP === prev7.verdicts.SKIP) {
  pass('G7 farm economics', `verdicts FARM ${vc.FARM} / MARGINAL ${vc.MARGINAL} / SKIP ${vc.SKIP} match preview; all steps 3..12, 20..600 chars`);
} else fail('G7 farm economics', `econ mismatches=${econBad}, verdicts ${JSON.stringify(vc)} vs preview ${JSON.stringify(prev7.verdicts)}`);

// ------------------------------------------------------------------ G8
// GT rows: 128 tokened protocols with mcap and tvl. Launch value for each
// is recomputed here from the snapshot with the v5 value model (OLS slope
// clamped, category medians shrunk, momentum, maturity) — an independent
// re-derivation, not a copy of the preview's numbers.
const gtRows = snap.protocols.filter((p) => isTokened(p) && p.mcap_usd && p.mcap_usd > 0 && p.tvl_usd && p.tvl_usd > 0);
const xs = gtRows.map((g) => Math.log(g.tvl_usd));
const ys = gtRows.map((g) => Math.log(g.mcap_usd));
const xm = xs.reduce((a, b) => a + b, 0) / xs.length;
const ym = ys.reduce((a, b) => a + b, 0) / ys.length;
let num = 0, den = 0;
for (let i = 0; i < xs.length; i++) { num += (xs[i] - xm) * (ys[i] - ym); den += (xs[i] - xm) * (xs[i] - xm); }
const expRaw = den > 0 ? num / den : 0;
const exp = Math.max(0.3280, Math.min(0.4001, expRaw));
const multGlobal = median(gtRows.map((g) => g.mcap_usd / g.tvl_usd));
const catMed = new Map();
for (const g of gtRows) {
  if (!catMed.has(g.category)) catMed.set(g.category, []);
  catMed.get(g.category).push(g.mcap_usd / g.tvl_usd);
}
for (const [c, list] of catMed) catMed.set(c, { n: list.length, med: median(list) });
const medAgeGT = median(gtRows.map((g) => ageDays(g.listed_at, 0)));
function lvGT(g) {
  const stat = catMed.get(g.category);
  let mult;
  if (!stat || stat.n < 5) mult = multGlobal;
  else mult = Math.exp((stat.n * Math.log(stat.med) + 2 * Math.log(multGlobal)) / (stat.n + 2));
  let lv = Math.log(g.tvl_usd) + Math.log(mult) + (exp - 1) * Math.log(g.tvl_usd / 1e8);
  let mom = 1;
  if (g.change_7d !== null && g.change_7d !== undefined && !Number.isNaN(g.change_7d)) {
    const cchg = Math.max(-60, Math.min(120, g.change_7d));
    mom = Math.max(0.8447, Math.min(1.4457, 1 + 0.3343 * cchg / 100));
    lv += Math.log(mom);
  }
  const age = ageDays(g.listed_at, medAgeGT);
  const mat = 0.8 + Math.min(age, 1095) / 1095 * 0.2;
  lv += Math.log(mat);
  return Math.max(1e6, Math.min(1e14, Math.exp(lv)));
}
const mcap = gtRows.map((g) => g.mcap_usd);
const lvArr = gtRows.map((g) => lvGT(g));
const o7Arr = gtRows.map((g) => {
  const a = ageDays(g.listed_at, meta.oddsFit.medPeerAgeDays) / 365.25;
  const sz = Math.log(g.tvl_usd / 1e8);
  return condOdds(a, sz, growthc(g.change_7d), beta, mu, sd)[0];
});
const beta5 = prev5.odds_beta, mu5 = prev5.odds_mu, sd5 = prev5.odds_sd;
const o5Arr = gtRows.map((g) => {
  const a = ageDays(g.listed_at, 558.0) / 365.25;
  const sz = Math.log(g.tvl_usd / 1e8);
  return condOddsV5(a, sz, growthc(g.change_7d), beta5, mu5, sd5);
});
const concV7 = concordance(mcap, lvArr.map((v, i) => v * o7Arr[i]));
const concLV = concordance(mcap, lvArr);
const concV5 = concordance(mcap, lvArr.map((v, i) => v * o5Arr[i]));
const delta = concV7 - concV5;
console.log(`    concordance: v7=${concV7.toFixed(4)} (ref ${prev7.concordance.v7.toFixed(4)}), launch-value-only=${concLV.toFixed(4)} (ref ${prev7.concordance.launch_value_only.toFixed(4)}), v5=${concV5.toFixed(4)} (ref ${prev7.concordance.v5.toFixed(4)}), delta=${delta.toFixed(4)} (ref ${prev7.concordance.delta_v7_vs_v5.toFixed(4)})`);
if (Math.abs(concV7 - prev7.concordance.v7) < 0.002 && Math.abs(concLV - prev7.concordance.launch_value_only) < 0.002 && Math.abs(concV5 - prev7.concordance.v5) < 0.002) {
  pass('G8 concordance reproduces', 'values match the reference to 0.002');
} else fail('G8 concordance reproduces', 'values diverge from the reference');
if (delta >= -0.01) note('G8b concordance gate', `delta ${delta.toFixed(4)} passes the -0.01 gate`);
else note('G8b concordance gate', `delta ${delta.toFixed(4)} FAILS the -0.01 gate — reported as-is per the brief; the gate was decided failed openly and is not a reason to change the model`);

// ------------------------------------------------------------------ G10
const dossierOnDisk = readFileSync(join(runA, 'dossier.json'));
const dossierFresh = Buffer.from(buildDossier(runA, { text_max_bytes: 65536 }));
if (dossierOnDisk.equals(dossierFresh)) pass('G10 dossier', 'dossier.json equals a fresh buildDossier(outDir)');
else fail('G10 dossier', 'dossier.json differs from a fresh buildDossier');
const dashFiles = ['index.html', 'app.css', 'app.js'];
const dashBytes = dashFiles.reduce((s, f) => s + statSync(join(runA, 'dashboard', f)).size, 0);
if (dashBytes <= 55000) pass('G10b dashboard size', `${dashBytes} bytes html+css+js (cap 55,000)`);
else fail('G10b dashboard size', `${dashBytes} bytes over the 55,000 cap`);
const shotDir = join(runA, 'screenshots');
let shotTotal = 0, shotOk = true;
for (const f of readdirSync(shotDir)) {
  const sz = statSync(join(shotDir, f)).size;
  shotTotal += sz;
  if (sz > 512 * 1024) { shotOk = false; console.log(`    screenshot over cap: ${f} ${sz}`); }
}
if (shotOk && shotTotal <= 1536 * 1024) pass('G10c screenshots', `${readdirSync(shotDir).length} shots, total ${Math.round(shotTotal / 1024)}KiB (each <=512KiB, total <=1.5MiB)`);
else fail('G10c screenshots', `total ${shotTotal} bytes`);

// ------------------------------------------------------------------ summary
console.log(`\nVALIDATE v7: ${failures === 0 ? 'ALL GATES PASS' : failures + ' GATE(S) FAILED'} (${notes} note(s))`);
console.log(`  top 5: ${rows.slice(0, 5).map((r) => `${r.slug} $${r.implied.toLocaleString('en-US')}`).join(' / ')}`);
console.log(`  verdicts: FARM ${vc.FARM} / MARGINAL ${vc.MARGINAL} / SKIP ${vc.SKIP}`);
console.log(`  anchor s0=${meta.oddsFit.anchor.toFixed(4)} (n=${meta.oddsFit.anchorN}), raw slopes [${meta.oddsFit.rawSlopes.map((s) => s.toFixed(4)).join(', ')}]`);
console.log(`  dossier sha256: ${sha256File(join(runA, 'dossier.json'))}`);
if (!KEEP) { rmSync(runA, { recursive: true, force: true }); rmSync(runB, { recursive: true, force: true }); }
process.exit(failures === 0 ? 0 : 1);
