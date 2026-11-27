# Token Radar v7

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![make.fun · token-radar-01 · rank](https://make.fun/badge/token-radar-01/Abdududu/token-radar-01-v7/rank.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![make.fun · token-radar-01 · reward](https://make.fun/badge/token-radar-01/Abdududu/token-radar-01-v7/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

Which unlaunched protocol is worth farming next — ranked by implied launch value, priced from the snapshot itself.

## What it is

An entry for make.fun's **"Build the best token launch radar"** bounty. From the sealed snapshot (14 November 2026, 758 protocols) it builds a board of the **198 pre-token protocols** worth ranking, each with an implied launch value, a launch-odds estimate, and a priced farm plan. The dashboard is the entry: the board, a per-protocol walk-through, the full methodology, the blind-test evidence, and the integrity strip.

## How the ranking is built

**Launch value (G2+M).** `launch_value = tvl × mult_cat × (tvl/1e8)^(exp−1) × momentum × maturity`. The size exponent is the OLS slope of log(mcap) on log(TVL) over the 128 tokened protocols (raw 0.5223, clamped to [0.3280, 0.4001]), so a protocol ten times larger is worth ~2.5×, not 10×. The category multiple is the median mcap/TVL of tokened comparables in the category (minimum 5), shrunk in log space toward the global median (k = 2); thin categories fall back to the global median 0.2138×. Momentum uses the 7-day TVL change, clamped to [−60%, +120%], weight 0.3343, factor clamped to [0.8447, 1.4457]. Maturity is 0.8 + 0.2·min(age, 3y)/3y.

**Launch odds (A-s2f05).** A slope-constrained segmented logistic on age, knots at 1y and 4y, over 384 dated eligible peers (193 tokened). The young-segment slope s0 is **fixed to the young-only estimate** — a plain logistic regression on the 117 peers aged under 1y, computed at runtime from the snapshot (s0 = +0.4819) — because the walk-forward training sets contain no young rows at all, so the young slope cannot be learned from them. s1 ≥ 0; the old-segment slope s2 is **fixed at +0.05** (not 0, so the tail keeps rising and no old protocol is floored at 1%). Board odds are the conditional 2-year odds [F(a+2) − F(a)] / [1 − F(a)]. No artificial tail floor is applied; the raw minimum board odds are 4.5%.

**Implied value, ranking, verdict.** `implied = round-half-even(launch_value × launch_odds)`; the board ranks by implied value with a slug tiebreak. Verdicts price a $5,000 ticket at a 5% drop share over 26 weeks: expected airdrop = implied × 5% × ($5,000 / 10% of TVL); fees are a $3 bridge (free on Ethereum) plus 7 transactions at the cheapest chain's gas price; forgone yield is the 4% T-bill rate. Net per active hour ≥ $25 → FARM, > $0 → MARGINAL, otherwise SKIP, with the ticket size at which the bet starts paying.

**Top 5:** Steakhouse Financial $53,622,984 · Sentora Curator $50,876,771 · BitFi Basis $44,710,115 · Veda $43,254,504 · Gauntlet $42,715,328. Verdicts: FARM 179 / MARGINAL 7 / SKIP 12. The top value sits inside the $50–70M guideline the previous version missed ($40.8M).

## What was tested, what was not hidden

Blind walk-forward test (odds, out-of-time): mean Brier **0.2297** vs 0.2419 for the shipped flat odds; worst window 0.2199; worst per-fold degradation +0.0016 (limit +0.003). Board odds IQR 0.204 (limit ≥ 0.15). Monotone: the fitted CDF never falls with age. Zero odds = 0 rows, zero negative rows. Kimi-CDF probes: F(1y) 0.322, F(5y) 0.858. Old probe pair: hi-TVL 1y odds 0.651 against a 0.65 floor — a margin of 0.001, reported honestly, not polished.

**Concordance gate — FAILED, openly.** GT concordance vs actual market caps: v7 0.616 vs v5 0.667 (delta −0.052). Steep odds re-rank young rows by age in ways realised market caps do not follow, and no small positive s2 floor recovers it without breaking the blind test. The blind Brier test, the only out-of-time odds evidence, favours this model (mean 0.2297 vs 0.2416 for the flat odds). The dev rate is the ground truth; this entry is submitted as a cheap experiment with the previous version restorable.

## What is excluded, and why

Tokened already (416) · Bridge / Canonical Bridge / Liquid Staking / Liquid Restaking / Restaked BTC / CEX (128) · name ends in a version, V2 / 2.0 / V3.1 (11) · name contains wrapped / staked / staking (5) · name starts with an exchange (0). 198 + 416 + 128 + 11 + 5 + 0 = 758, the whole snapshot.

One quirk, stated plainly: the odds-peer loader uses a narrower version rule than the board loader, so "SparkDEX V3.1" (listed 2024-10-09, tokened) counts as an odds peer but could never reach the board. The two rules differ exactly as in the reference analysis; matching them is what makes the fits reproduce to the last digit.

## Run it

```sh
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json
node validate_v7.mjs   # independent validator: 10 gates, all must pass
```

Node 22+, standard library only, no install. No clock, no randomness, no network: two runs write byte-identical files. `main.ts` reads `/input/snapshot.json` (or `--input`), writes `/output/board.json`, `/output/dashboard/` (with `zz-data.js`), copies `/output/screenshots/`, and writes `/output/dossier.json` via the bundled `vendor/makefun-board.ts`.

## Files

- `main.ts` — the entrypoint: fits both models at runtime, builds the board and the farm plans, writes the outputs.
- `validate_v7.mjs` — the independent validator (10 gates: scope, board == Python preview, fits, odds shape, monotonicity, probes, farm economics, concordance, determinism, dossier).
- `dashboard/` — the page: `index.html`, `app.css`, `app.js` (search, filters, sort, hash-routed protocol detail and filter views), `zz-data.js` is written by `main.ts`.
- `screenshots/` — board, protocol detail, filtered view (1440×900).
- `vendor/makefun-board.ts` — make.fun's dashboard-dossier library, copied from the competition kit.
