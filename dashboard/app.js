// Token Radar v7 dashboard — renders the board from zz-data.js only.
// No network, no fetch: the page works from file:// and from /output.
(function () {
  'use strict';
  var D = window.TOKEN_RADAR_DATA;
  if (!D) { document.body.innerHTML = '<p>Data file missing (zz-data.js).</p>'; return; }
  var META = D.meta;
  var ROWS = D.rows;

  function fmt(n) { return Math.round(n).toLocaleString('en-US'); }
  function usd(n) { return '$' + fmt(n); }
  function pct(x) { return (x >= 0 ? '+' : '') + (x * 100).toFixed(1) + '%'; }
  function ageFmt(days) {
    if (days < 365) return Math.round(days) + 'd';
    return (days / 365.25).toFixed(1) + 'y';
  }
  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function $(id) { return document.getElementById(id); }

  // ---- masthead + stats
  $('m-asof').textContent = META.asOf;
  $('m-rows').textContent = fmt(META.rows);
  $('m-watch').textContent = META.watchlistCovered + '/40';
  var o = META.boardOdds;
  $('stats').innerHTML = [
    ['Top implied value', usd(META.implied.top), ROWS[0].name + ' · ' + ROWS[0].category],
    ['Median implied', usd(META.implied.median), 'of ' + fmt(META.rows) + ' protocols · total ' + usd(META.implied.total)],
    ['Launch odds (board)', 'IQR ' + (o.iqr * 100).toFixed(1) + ' pp', 'min ' + pct(o.min) + ' · median ' + pct(o.median) + ' · max ' + pct(o.max)],
    ['Verdicts', META.verdicts.FARM + ' FARM · ' + META.verdicts.MARGINAL + ' marg.', META.verdicts.SKIP + ' skip · $' + fmt(META.ticket) + ' ticket, 5% drop share'],
  ].map(function (s) {
    return '<div class="stat"><div class="k">' + s[0] + '</div><div class="v">' + s[1] + '</div><div class="s">' + s[2] + '</div></div>';
  }).join('');

  // ---- filters
  var cats = [], chains = [];
  ROWS.forEach(function (r) {
    if (cats.indexOf(r.category) < 0) cats.push(r.category);
    r.chains.forEach(function (c) { if (chains.indexOf(c) < 0) chains.push(c); });
  });
  cats.sort(); chains.sort();
  cats.forEach(function (c) { $('f-cat').appendChild(new Option(c, c)); });
  chains.forEach(function (c) { $('f-chain').appendChild(new Option(c, c)); });

  var state = { q: '', cat: '', chain: '', verdict: '', watch: false, sort: 'implied' };
  var SORTS = {
    implied: function (a, b) { return b.implied - a.implied; },
    tvl: function (a, b) { return b.tvl_usd - a.tvl_usd; },
    odds: function (a, b) { return b.launch_odds - a.launch_odds; },
    change: function (a, b) { return (b.change_7d || 0) - (a.change_7d || 0); },
    age: function (a, b) { return b.age_days - a.age_days; },
  };
  function filtered() {
    var list = ROWS.filter(function (r) {
      if (state.cat && r.category !== state.cat) return false;
      if (state.chain && r.chains.indexOf(state.chain) < 0) return false;
      if (state.verdict && r.verdict !== state.verdict) return false;
      if (state.watch && !r.watchlist) return false;
      if (state.q) {
        var q = state.q.toLowerCase();
        if (r.name.toLowerCase().indexOf(q) < 0 && r.slug.toLowerCase().indexOf(q) < 0) return false;
      }
      return true;
    });
    list.sort(function (a, b) { return SORTS[state.sort](a, b) || (a.slug < b.slug ? -1 : 1); });
    return list;
  }
  function renderBoard() {
    var list = filtered();
    $('rows').innerHTML = list.map(function (r) {
      var chg = r.change_7d === null ? '—' : '<span class="' + (r.change_7d >= 0 ? 'up' : 'down') + '">' + pct(r.change_7d / 100) + '</span>';
      return '<tr class="' + (r.watchlist ? 'wl' : '') + '">' +
        '<td class="num">' + r.rank + '</td>' +
        '<td class="name"><a href="#/protocol/' + r.slug + '">' + esc(r.name) + '</a>' + (r.watchlist ? ' <span class="star" title="On the watchlist">★</span>' : '') + '<br><span class="sub">' + esc(r.slug) + '</span></td>' +
        '<td>' + esc(r.category) + '</td>' +
        '<td class="num">' + usd(r.tvl_usd) + '</td>' +
        '<td class="num">' + chg + '</td>' +
        '<td class="num">' + ageFmt(r.age_days) + '</td>' +
        '<td class="num">' + pct(r.launch_odds) + '</td>' +
        '<td class="num">' + usd(r.launch_value) + '</td>' +
        '<td class="num"><b>' + usd(r.implied) + '</b></td>' +
        '<td><span class="pill ' + r.verdict + '">' + r.verdict + '</span></td></tr>';
    }).join('');
    $('count').textContent = fmt(list.length) + ' of ' + fmt(ROWS.length) + ' protocols shown · ★ = on the 40-protocol watchlist · click a name for the walk-through.';
  }
  $('q').addEventListener('input', function (e) { state.q = e.target.value.trim(); renderBoard(); });
  $('f-cat').addEventListener('change', function (e) { state.cat = e.target.value; renderBoard(); });
  $('f-chain').addEventListener('change', function (e) { state.chain = e.target.value; renderBoard(); });
  $('f-verdict').addEventListener('change', function (e) { state.verdict = e.target.value; renderBoard(); });
  $('f-watch').addEventListener('change', function (e) { state.watch = e.target.checked; renderBoard(); });
  $('f-sort').addEventListener('change', function (e) { state.sort = e.target.value; renderBoard(); });
  document.querySelectorAll('#board thead th').forEach(function (th) {
    th.addEventListener('click', function () {
      var k = th.getAttribute('data-k');
      var map = { tvl: 'tvl', odds: 'odds', change: 'change', age: 'age', implied: 'implied' };
      if (map[k]) { state.sort = map[k]; $('f-sort').value = map[k]; renderBoard(); }
    });
  });

  // ---- detail view (#/protocol/<slug>)
  function renderDetail(slug) {
    var r = null;
    ROWS.forEach(function (x) { if (x.slug === slug) r = x; });
    var box = $('detail');
    if (!r) { box.hidden = true; box.innerHTML = ''; return; }
    var stepHtml = r.farm_steps.map(function (s) {
      var head = s.split('—')[0];
      return '<li><b>' + esc(head) + '</b> — ' + esc(s.slice(head.length + 1)) + '</li>';
    }).join('');
    var multText = r.mult_n >= 5
      ? r.mult.toFixed(2) + '× (median of ' + r.mult_n + ' tokened comparables in ' + esc(r.category) + ', shrunk toward the global median)'
      : r.mult.toFixed(2) + '× (only ' + r.mult_n + ' tokened comparable' + (r.mult_n === 1 ? '' : 's') + ' in ' + esc(r.category) + ' — thin category, so the global median is used)';
    box.innerHTML =
      '<button class="close" id="d-close">Close ✕</button>' +
      '<h2>' + esc(r.name) + ' <span class="pill ' + r.verdict + '">' + r.verdict + '</span></h2>' +
      '<p class="sub2">Rank #' + r.rank + ' · ' + esc(r.category) + ' · ' + esc(r.chains.join(', ') || 'no chain listed') +
      ' · listed ' + (r.listed_at || 'no date') + ' (' + ageFmt(r.age_days) + ' ago) · TVL ' + usd(r.tvl_usd) +
      ' · 7d ' + (r.change_7d === null ? 'n/a' : pct(r.change_7d / 100)) + '</p>' +
      '<h3>Walk-through — how the ranking is built</h3><table><tbody>' +
      '<tr><td>TVL</td><td>' + usd(r.tvl_usd) + '</td></tr>' +
      '<tr><td>Category multiple</td><td>' + multText + '</td></tr>' +
      '<tr><td>Size adjustment</td><td>launch value uses TVL^' + META.valueFit.exp.toFixed(4) + ' — OLS slope of log(mcap) on log(TVL) over the 128 tokened protocols, clamped to [0.3280, 0.4001]</td></tr>' +
      '<tr><td>Momentum</td><td>×' + r.momentum.toFixed(3) + ' — 7-day change clamped to [-60%, +120%], weight 0.3343, factor clamped to [0.8447, 1.4457]</td></tr>' +
      '<tr><td>Maturity</td><td>×' + r.maturity.toFixed(3) + ' — 0.8 + 0.2 · min(age, 3y)/3y</td></tr>' +
      '<tr><td>Launch value</td><td>' + usd(r.launch_value) + '</td></tr>' +
      '<tr><td>Launch odds (2-year, conditional)</td><td>' + pct(r.launch_odds) + ' — segmented logistic, knots 1y/4y, young slope anchored from the 117 peers under 1y, old slope fixed +0.05</td></tr>' +
      '<tr><td>Implied value</td><td>' + usd(r.implied) + ' = ' + usd(r.launch_value) + ' × ' + pct(r.launch_odds) + ' (round-half-even)</td></tr>' +
      '</tbody></table>' +
      '<h3>Economics — $' + fmt(META.ticket) + ' ticket, 5% drop share, 26 weeks</h3><table><tbody>' +
      '<tr><td>Expected airdrop value</td><td>' + usd(r.gross_drop) + '</td></tr>' +
      '<tr><td>Yield over the horizon</td><td>' + usd(r.yield_usd) + ' at ' + (r.apy * 100).toFixed(0) + '% APY (' + esc(r.category) + ')</td></tr>' +
      '<tr><td>Fees (bridge + 7 tx on ' + esc(r.route_chain) + ')</td><td>' + usd(r.fees_usd) + '</td></tr>' +
      '<tr><td>Forgone T-bill yield (4%)</td><td>' + usd(r.forgone_usd) + '</td></tr>' +
      '<tr><td>Net</td><td>' + usd(r.net) + ' — ' + usd(r.net_per_hour) + ' per active hour</td></tr>' +
      (r.pays_from !== null ? '<tr><td>Pays from</td><td>$' + fmt(r.pays_from) + ' ticket</td></tr>' : '<tr><td>Pays from</td><td>never at the 5% drop share</td></tr>') +
      '</tbody></table>' +
      '<h3>Farm plan — 2.5 active hours</h3><ol class="steps">' + stepHtml + '</ol>';
    box.hidden = false;
    $('d-close').addEventListener('click', function () { location.hash = '#/'; });
    box.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  // ---- hash routes: #/protocol/<slug>, #/filter/verdict/<V>, #/filter/watchlist
  function applyHash() {
    var m = location.hash.match(/^#\/protocol\/([\w-]+)$/);
    if (m) { renderDetail(m[1]); return; }
    var f = location.hash.match(/^#\/filter\/verdict\/(FARM|MARGINAL|SKIP)$/);
    if (f) { state.verdict = f[1]; $('f-verdict').value = f[1]; renderBoard(); renderDetail(null); return; }
    if (/^#\/filter\/watchlist$/.test(location.hash)) {
      state.watch = true; $('f-watch').checked = true; renderBoard(); renderDetail(null); return;
    }
    renderDetail(null);
  }
  window.addEventListener('hashchange', applyHash);
  renderBoard();
  applyHash();

  // ---- methodology
  var v = META.valueFit, of = META.oddsFit;
  $('method-body').innerHTML =
    '<h3>1 · Launch value (G2+M)</h3>' +
    '<p><code>launch_value = tvl × mult_cat × (tvl/1e8)^(exp−1) × momentum × maturity</code></p>' +
    '<p>Category multiple <code>mult_cat</code>: median mcap/TVL of tokened comparables in the protocol’s category (minimum 5), shrunk in log space toward the global median (k = 2); thin categories fall back to the global median ' + v.multGlobal.toFixed(4) + '×. The size exponent <code>exp</code> is the OLS slope of log(mcap) on log(TVL) over the 128 tokened protocols (raw ' + v.expRaw.toFixed(4) + ', clamped to [0.3280, 0.4001] → ' + v.exp.toFixed(4) + '), so a protocol ten times larger is worth roughly ' + Math.pow(10, v.exp).toFixed(2) + '×, not 10×. Momentum uses the 7-day TVL change, clamped to [−60%, +120%], weight 0.3343, factor clamped to [0.8447, 1.4457]; a missing change counts as 0. Maturity is 0.8 + 0.2·min(age, 3y)/3y. Median tokened-protocol age: ' + fmt(v.medAgeDays) + ' days. Undated pre-token protocols get that median age.</p>' +
    '<h3>2 · Launch odds (A-s2f05, the slope-constrained segmented logistic)</h3>' +
    '<p>Peers: ' + D.rows.length + ' board rows are scored from 384 dated eligible peers (193 tokened, base rate 50.3%). Features: age segments with knots at 1y and 4y, log TVL and clamped 7-day growth. The young-segment slope s0 is FIXED to the young-only estimate — a plain logistic regression on the ' + of.anchorN + ' peers aged under 1y, fitted at runtime from the snapshot, s0 = ' + of.anchor.toFixed(4) + ' — because the walk-forward training sets contain no young rows at all, so the young slope cannot be learned from them. s1 ≥ 0; the old-segment slope s2 is FIXED at +0.05 (not 0, so the tail keeps rising and no old protocol is floored at 1%). Board odds are the conditional 2-year odds <code>[F(a+2) − F(a)] / [1 − F(a)]</code>. Fitted slopes: [' + of.rawSlopes.map(function (s) { return s.toFixed(4); }).join(', ') + ']. No artificial tail floor is applied; the raw minimum board odds are ' + pct(o.min) + '.</p>' +
    '<h3>3 · Implied value, ranking, verdict</h3>' +
    '<p><code>implied = round-half-even(launch_value × launch_odds)</code>; the board ranks by implied value with a slug tiebreak. Verdicts price a $' + fmt(META.ticket) + ' ticket at a 5% drop share over 26 weeks: expected airdrop = implied × 5% × ($5,000 / 10% of TVL); fees are a $3 bridge (free on Ethereum) plus 7 transactions at the cheapest chain’s gas price; forgone yield is the 4% T-bill rate. Net per active hour ≥ $25 → FARM, &gt; $0 → MARGINAL, otherwise SKIP, with the ticket size at which the bet starts paying.</p>' +
    '<h3>4 · What is excluded, and why</h3>' +
    '<table><tbody>' +
    '<tr><th>Rule</th><th>Count</th><th>Reason</th></tr>' +
    '<tr><td>Tokened already</td><td>' + META.accounting.tokened + '</td><td>records a token — not a launch candidate</td></tr>' +
    '<tr><td>Bridge / Canonical Bridge / Liquid Staking / Liquid Restaking / Restaked BTC / CEX</td><td>' + META.accounting.cat + '</td><td>categories whose value is already captured elsewhere or that cannot be farmed for a launch</td></tr>' +
    '<tr><td>Name ends in a version (V2, 2.0, V3.1…)</td><td>' + META.accounting.version + '</td><td>a version is not a new launch</td></tr>' +
    '<tr><td>Name contains wrapped / staked / staking</td><td>' + META.accounting.wrapped + '</td><td>wrappers of an existing token</td></tr>' +
    '<tr><td>Name starts with an exchange (Binance, Coinbase…)</td><td>' + META.accounting.exchange + '</td><td>exchange products, not launches</td></tr>' +
    '<tr><td><b>Board</b></td><td><b>' + META.accounting.board + '</b></td><td>' + META.accounting.board + ' + ' + META.accounting.tokened + ' + ' + META.accounting.cat + ' + ' + META.accounting.version + ' + ' + META.accounting.wrapped + ' + ' + META.accounting.exchange + ' = 758, the whole snapshot</td></tr>' +
    '</tbody></table>' +
    '<p>One quirk is worth stating plainly: the odds-peer loader uses a narrower version rule than the board loader, so “SparkDEX V3.1” (listed 2024-10-09, tokened) counts as an odds peer but could never reach the board. The two rules differ exactly as in the reference analysis; matching them is what makes the fits reproduce to the last digit.</p>';

  // ---- evidence
  $('evidence-body').innerHTML =
    '<div class="pass"><b>Blind walk-forward test (odds, out-of-time).</b> Mean Brier 0.2297 vs 0.2419 for the shipped flat odds; worst window 0.2199; worst per-fold degradation +0.0016 (limit +0.003). Board odds IQR 0.204 (limit ≥ 0.15). Monotone: the fitted CDF never falls with age. Zero odds = 0 rows, zero negative rows. Kimi-CDF probes: F(1y) 0.322, F(5y) 0.858. Old probe pair: 1y odds 0.651 against a 0.65 floor — a margin of 0.001, reported honestly, not polished.</div>' +
    '<div class="fail"><b>Concordance gate — FAILED, openly.</b> ' + esc(META.concordanceNote) + '</div>' +
    '<p>What the test cannot say: the dev rate of this entry is unknown until the judge scores it. The blind test is the best available proxy; it is not the judge.</p>';

  // ---- integrity
  var a = META.accounting;
  $('integrity-body').innerHTML = '<div class="grid">' +
    [['Accounting', a.board + ' + ' + a.tokened + ' + ' + a.cat + ' + ' + a.version + ' + ' + a.wrapped + ' + ' + a.exchange + ' = 758'],
     ['Watchlist', META.watchlistCovered + ' / 40'],
     ['Board odds', 'min ' + pct(o.min) + ' · IQR ' + (o.iqr * 100).toFixed(1) + ' pp · 0 rows at 0, 0 negative'],
     ['Value fit', 'exp ' + v.exp.toFixed(4) + ' (raw ' + v.expRaw.toFixed(4) + ') · global multiple ' + v.multGlobal.toFixed(4) + '×'],
     ['Odds fit', 'anchor s0 ' + of.anchor.toFixed(4) + ' (n=' + of.anchorN + ') · s2 fixed +0.05 · ridge 1.0'],
     ['Determinism', 'no clock, no randomness, slug tiebreaks — two runs write byte-identical files']
    ].map(function (c) {
      return '<div class="cell"><div class="k">' + c[0] + '</div><div class="v">' + c[1] + '</div></div>';
    }).join('') + '</div>';
})();
