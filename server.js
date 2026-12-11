const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const store = require('./lib/store');
const macroLib = require('./lib/macro');
let macroRefreshInFlight = null; // shared so ten readers trigger one refresh
const db = require('./lib/db');
const log = require('./lib/logger');
const { getFX, getFXList, maybeRefreshFX } = require('./lib/fx');
const { marketInfo } = require('./lib/market');
const CoLogo = require('./public/logo.js');
const FinView = require('./public/finview.js');
FinView.setLang('mk'); // SSR pages are MK-only, like the rest of the site
const PKG = require('./package.json');

// Shared secret for expensive/admin endpoints (backfill, refresh, logs).
// Unset = open (local dev). Set ADMIN_TOKEN in production and pass it as
// ?token= or the x-admin-token header.
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
function isAdmin(url, req) {
  if (!ADMIN_TOKEN) return true;
  return url.searchParams.get('token') === ADMIN_TOKEN ||
    req.headers['x-admin-token'] === ADMIN_TOKEN;
}
function needAdmin(url, req, res) {
  if (isAdmin(url, req)) return true;
  sendJson(res, { error: 'forbidden' }, 403);
  return false;
}

// One-time deep-history migration key. Kept apart from ADMIN_TOKEN so the
// migration can be driven without rotating (or ever reading) the user's admin
// credential. Unset it in the dashboard once the fill is done.
const DEEP_KEY = process.env.DEEP_KEY || '';
const PORT = process.env.PORT || 8080;
log.info(`config PORT env="${process.env.PORT}" listening on=${PORT}`);
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
};

// ---- SEO / SSR helpers ----
const SITE_URL = (process.env.SITE_URL || 'https://mseberza.info').replace(/\/$/, '');

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function fmtN(n, dec = 2) {
  if (n == null || isNaN(n)) return '—';
  return Number(n).toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec });
}
function pctCls(v) { return v == null ? '' : v > 0 ? 'up' : v < 0 ? 'down' : ''; }
function pctStr(v) { return v == null || isNaN(v) ? '—' : (v >= 0 ? '+' : '') + fmtN(v) + '%'; }

// Minimal crawlable MK shell shared by the SSR pages.
// Shared topbar markup — identical to index.html / widgets.html so the header
// is consistent on every page. Chips are filled by widget.js (W.initTopbar).
const TOPBAR_HTML = `<header class="topbar">
  <a class="brand" href="/">
    <div class="brand-icon">
      <svg class="brand-mark" viewBox="0 0 32 32" width="32" height="32" role="img" aria-label="MSE Berza" focusable="false">
        <rect class="mark-tile" width="32" height="32" rx="8" fill="#0B2E52" />
        <path d="M5.5 25 L10.5 12.5 L16 20 L21.5 8.5 L26.5 25" fill="none" stroke="#DCE8FF"
              stroke-width="2.9" stroke-linecap="round" stroke-linejoin="round" />
        <circle cx="21.5" cy="8.5" r="3" fill="#FFD845" stroke="#0B2E52" stroke-width="1.5" />
      </svg>
    </div>
    <div class="brand-text">
      <span class="brand-name">MSE Berza</span>
      <span class="brand-sub">Македонска берза во живо</span>
    </div>
  </a>
  <nav class="topnav" aria-label="Главна навигација">
    <a class="topbar-link" href="/makro">Макро</a>
    <a class="topbar-link" href="/prasanja">Прашања</a>
  </nav>
  <div class="topbar-right">
    <button type="button" class="market-status" id="marketStatus" aria-live="polite">—</button>
    <button type="button" id="mbiChip">MBI10</button>
    <button type="button" id="fxChip">€ — · <span class="fx-usd">$ —</span></button>
    <span class="topbar-icons">
      <button class="icon-btn" id="themeToggle" title="Toggle theme / Промени тема" aria-label="Toggle theme / Промени тема">
        <span class="material-symbols-outlined" id="themeIcon" aria-hidden="true">dark_mode</span>
      </button>
    </span>
  </div>
</header>`;

// `h1Html` lets a caller pass pre-built markup (e.g. the company logo before
// the title); when absent `h1` is escaped as plain text.
function pageShell({ title, description, canonical, h1, h1Html, bodyHtml, jsonLd }) {
  return `<!DOCTYPE html>
<html lang="mk" data-theme="light">
<head>
<meta charset="utf-8" />
<!-- Pre-paint theme: apply the saved choice before first paint so dark-mode
     users never see a light flash on content pages (matches index.html). -->
<script>try{document.documentElement.dataset.theme=localStorage.getItem('mse_theme')||'light'}catch(e){document.documentElement.dataset.theme='light'}</script>
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="theme-color" id="themeColorMeta" content="#F8F9FB" />
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}" />
<link rel="canonical" href="${esc(canonical)}" />
<link rel="icon" type="image/svg+xml" href="/favicon.svg?v=2" />
<!-- Preconnect for font loading -->
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<!-- Inter font for UI — same links as the homepage so every page renders the
     topbar and footer in Inter, not the system fallback. -->
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap" rel="stylesheet" />
<!-- Material Symbols variable font (display=block: icon ligature text is hidden
     until the font loads, so late font loading can never reflow the layout) -->
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Material+Symbols+Outlined:opsz,wght,FILL,GRAD@20..48,100..700,0..1,-50..200&display=block" />
<link rel="stylesheet" href="/styles.css?v=7.49" />
<meta property="og:site_name" content="MSE Berza" />
<meta property="og:type" content="website" />
<meta property="og:url" content="${esc(canonical)}" />
<meta property="og:title" content="${esc(title)}" />
<meta property="og:description" content="${esc(description)}" />
<meta property="og:image" content="${SITE_URL}/favicon-192.png" />
${jsonLd ? `<script type="application/ld+json">${JSON.stringify(jsonLd)}</script>` : ''}
<style>
  body { overflow: auto; }
  .seo-wrap { max-width: 880px; width: 100%; margin: 0 auto; padding: 24px 20px 40px; display: flex; flex-direction: column; gap: 14px; flex: 1 1 auto; }
  /* Unprefixed (specificity 0,0,1) on purpose: page-specific class rules
     (e.g. .faq-sec-title, .faq-a p) must be able to override these. */
  h1 { font-size: 28px; line-height: 1.25; }
  /* h2 sits above body/FAQ-question text so section headings read as headings. */
  h2 { font-size: 20px; line-height: 1.3; margin-top: 10px; color: var(--md-sys-color-on-surface); }
  h3 { font-size: 16px; line-height: 1.4; margin-top: 8px; color: var(--md-sys-color-on-surface); }
  p, li { font-size: 15px; line-height: 1.75; color: var(--md-sys-color-on-surface); }
  /* Keep long-form prose inside the 50–75ch readability band while tables
     (and the sitemap) can still use the full container width. */
  .seo-wrap > p, .seo-wrap > ul, .seo-wrap > ol, .seo-wrap > blockquote { max-width: 72ch; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; }
  th, td { padding: 8px 10px; border-bottom: 1px solid var(--md-sys-color-outline-variant); text-align: left; }
  td.num, th.num { text-align: right; font-feature-settings: 'tnum' 1; }
  .up { color: var(--md-sys-color-positive); }
  .down { color: var(--md-sys-color-negative); }
  /* Company logo inside the /s/{SYM} SSR heading. */
  .h1-logo { display: inline-flex; vertical-align: -4px; margin-right: 10px; }
  .cta { display: inline-block; margin-top: 4px; padding: 10px 16px; border-radius: 8px; background: var(--md-sys-color-primary); color: var(--md-sys-color-on-primary); font-weight: 700; text-decoration: none; font-size: 13px; width: max-content; }
  /* :hover needs stating explicitly: the global a:hover (styles.css) beats
     .cta on specificity and would recolor the button text link-blue — nearly
     identical to the primary bg in both themes, i.e. unreadable. */
  .cta:hover { color: var(--md-sys-color-on-primary); text-decoration: none; }
  /* ---- /makro ---- */
  .macro-hero { border: 1px solid var(--md-sys-color-outline-variant); border-radius: 14px; padding: 16px 18px; background: var(--md-sys-color-surface-variant); display: flex; flex-direction: column; gap: 10px; }
  .macro-hero h2 { margin: 0; font-size: 15px; letter-spacing: .01em; }
  .macro-hero-lead { margin: 0; font-size: 13px; line-height: 1.5; color: var(--md-sys-color-on-surface-variant); max-width: 62ch; }
  .macro-hero-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
  .mh-item { display: flex; flex-direction: column; gap: 4px; }
  .mh-item > span { font-size: 11px; letter-spacing: .06em; text-transform: uppercase; color: var(--md-sys-color-on-surface-variant); }
  .mh-item > strong { font-size: 24px; line-height: 1.1; font-weight: 800; font-variant-numeric: tabular-nums; }
  .mh-real { border-left: 2px solid var(--md-sys-color-outline-variant); padding-left: 14px; }
  .macro-hero-note { margin: 0; font-size: 11px; color: var(--md-sys-color-on-surface-variant); }
  /* Two up on narrow screens, four across from 760px — auto-fit gave 3+1
     and left a hole under the last card at the page's real content width. */
  .macro-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; margin-top: 4px; }
  @media (min-width: 760px) { .macro-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); } }
  .mcard { border: 1px solid var(--md-sys-color-outline-variant); border-radius: 14px; padding: 13px 15px 12px; display: flex; flex-direction: column; gap: 5px; }
  .mcard-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
  .mcard-head h2 { margin: 0; font-size: 13px; font-weight: 700; line-height: 1.3; }
  .mcard-freq { font-size: 10px; letter-spacing: .06em; text-transform: uppercase; color: var(--md-sys-color-on-surface-variant); }
  .mcard-val { font-size: 25px; font-weight: 800; line-height: 1.1; font-variant-numeric: tabular-nums; }
  .mcard-unit { font-size: 12px; font-weight: 600; margin-left: 3px; color: var(--md-sys-color-on-surface-variant); }
  .mcard-sub { font-size: 11px; color: var(--md-sys-color-on-surface-variant); font-variant-numeric: tabular-nums; }
  .mcard-spark { width: 100%; height: 38px; color: var(--md-sys-color-primary); opacity: .85; }
  .mcard-desc { margin: 0; font-size: 11px; line-height: 1.45; color: var(--md-sys-color-on-surface-variant); }
  .macro-source { font-size: 12px; color: var(--md-sys-color-on-surface-variant); }
  @media (max-width: 560px) {
    .macro-hero-grid { grid-template-columns: 1fr 1fr; }
    .mh-real { border-left: 0; padding-left: 0; }
  }
</style>

<!-- Google tag (gtag.js) -->
<script async src="https://www.googletagmanager.com/gtag/js?id=G-HTQV2NXQ1L"></script>
<script>
  window.dataLayer = window.dataLayer || [];
  function gtag(){dataLayer.push(arguments);}
  gtag('js', new Date());
  gtag('config', 'G-HTQV2NXQ1L');
</script>
</head>
<body>
<a class="skip-link" href="#main">Прескокни до содржината</a>
${TOPBAR_HTML}
<main class="seo-wrap" id="main" tabindex="-1">
<h1>${h1Html || esc(h1)}</h1>
${bodyHtml}
</main>
<footer class="foot"><span class="material-symbols-outlined" aria-hidden="true" style="font-size:14px;margin-right:6px;opacity:0.6">database</span>Податоци преземени од <a href="https://www.mse.mk" target="_blank" rel="noopener">mse.mk</a> — бесплатни јавни податоци — за едукативна намена. · <a href="/makro">Макро</a> · <a href="/prasanja">Прашања</a> · <a href="/za-nas">За нас</a> · <a href="/izvor-na-podatoci">Извор на податоци</a> · <a href="/metodologija">Методологија</a> · <a href="/widgets.html">Виџети</a> · <a href="/sitemap">Мапа на сајтот</a> · v${esc(PKG.version)}</footer>
<script src="/widget.js?v=14"></script>
<script>if (window.W && W.initTopbar) W.initTopbar();</script>
<!-- Vercel Web Analytics -->
<script defer src="/_vercel/insights/script.js"></script>
</body>
</html>`;
}

// First-paint rows for the dashboard (same markup the client re-renders).
function ssrQuoteRows(quotes, n) {
  const rows = quotes
    .filter((q) => q.primary !== false && q.liq === true)
    .sort((a, b) => (b.value || 0) - (a.value || 0))
    .slice(0, n);
  return rows.map((r) => {
    let range = '—';
    const lo = r.week52Min, hi = r.week52Max, cur = r.lastPrice;
    if (lo != null && hi != null && cur != null) {
      const pct = hi === lo ? 50 : Math.max(0, Math.min(100, ((cur - lo) / (hi - lo)) * 100));
      range = `<div class="wk-range-bar" role="img" aria-label="52-week range: ${fmtN(lo, 0)} – ${fmtN(hi, 0)}, current ${fmtN(cur, 0)}"><div class="wk-range-fill" style="left:0;width:${pct}%;background:${cur >= (lo + hi) / 2 ? 'var(--md-sys-color-positive)' : 'var(--md-sys-color-negative)'}"></div><div class="wk-range-pointer" style="left:calc(${pct}% - 1.5px)"></div></div><div class="wk-range-labels"><span>${fmtN(lo, 0)}</span><span>${fmtN(hi, 0)}</span></div>`;
    }
    return `<tr data-sym="${esc(r.symbol)}" tabindex="0" aria-label="${esc(r.symbol + (r.name ? ' — ' + r.name : '') + ', ' + fmtN(r.lastPrice) + ', ' + pctStr(r.changePct))}"><td class="sym"><div class="sym-inner"><button type="button" class="star-btn" data-star="${esc(r.symbol)}" title="Додај во листата" aria-label="Додај ${esc(r.symbol)} во листата" aria-pressed="false"><span class="material-symbols-outlined" aria-hidden="true" style="font-variation-settings:'FILL' 0, 'wght' 400, 'GRAD' 0, 'opsz' 20">star</span></button>${CoLogo.icon(r.symbol, r.name, r.site, 22, r.fav, r.favv)}<span class="sym-text">${esc(r.symbol)}</span></div></td><td class="comp">${esc(r.name || '')}</td><td class="spark"><canvas data-spark="${esc(r.symbol)}"></canvas></td><td class="num">${fmtN(r.lastPrice)}</td><td class="num ${pctCls(r.changePct)}"><span class="chg-pill">${pctStr(r.changePct)}</span></td><td class="num">${fmtN(r.volume, 0)}</td><td class="num div-yield" data-yield="${esc(r.symbol)}">—</td><td class="wk-range">${range}</td></tr>`;
  }).join('\n');
}

function sendRaw(res, buf, contentType, req, status = 200, extraHeaders = {}) {
  const ae = (req && req.headers && req.headers['accept-encoding']) || '';
  if (buf.length > 1024 && /\bgzip\b/.test(ae)) {
    res.writeHead(status, { 'Content-Type': contentType, 'Content-Encoding': 'gzip', ...extraHeaders });
    return res.end(zlib.gzipSync(buf));
  }
  res.writeHead(status, { 'Content-Type': contentType, ...extraHeaders });
  return res.end(buf);
}

// An empty payload means "not ready / no data yet", never "cache this".
// Without this, a request that races the DB init (cold start on serverless)
// returns an empty list that a CDN then pins at the edge for the whole TTL.
function isEmptyPayload(obj) {
  if (obj == null) return true;
  if (Array.isArray(obj)) return obj.length === 0;
  if (typeof obj !== 'object') return false;
  if ('eur' in obj || 'usd' in obj) return obj.eur == null && obj.usd == null;
  for (const key of ['quotes', 'symbols', 'dividends', 'list', 'rows']) {
    if (Array.isArray(obj[key])) return obj[key].length === 0;
  }
  // Macro: { series: { cpi, gdp, … } } — an empty map is an empty payload, and
  // caching it at the edge for 30 min is exactly how the first version served
  // 'no series' long after the cron had filled them in.
  if (obj.series && typeof obj.series === 'object' && !Array.isArray(obj.series)) {
    if (Object.keys(obj.series).length === 0) return true;
  }
  return false;
}

function sendJson(res, obj, status = 200, req = null, sMaxAge = 0, maxAge = 0) {
  // sMaxAge > 0 → cacheable at the CDN edge for that many seconds, while the
  // browser keeps revalidating. Public read APIs only — and only when the
  // payload actually has data (see isEmptyPayload). maxAge adds browser cache.
  const empty = isEmptyPayload(obj);
  const cacheable = sMaxAge > 0 && !empty && status < 400;
  const parts = [];
  if (cacheable) {
    if (maxAge > 0) parts.push(`max-age=${maxAge}`);
    parts.push(`s-maxage=${sMaxAge}`, 'stale-while-revalidate=300');
  }
  const headers = cacheable
    ? { 'Cache-Control': 'public, ' + parts.join(', ') }
    : (sMaxAge > 0 || status >= 400 || empty ? { 'Cache-Control': 'no-store' } : {});
  sendRaw(res, Buffer.from(JSON.stringify(obj)), 'application/json; charset=utf-8', req, status, headers);
}

// Read + parse a small JSON request body (POST endpoints).
function readJsonBody(req, limit = 16384) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > limit) { reject(new Error('body too large')); req.destroy(); }
    });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(new Error('invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function sendFile(res, file, req = null) {
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found');
    }
    const ext = path.extname(file);
    // CSS/JS: short cache so CDN picks up new versions quickly.
    // HTML: no-cache so the latest version (with cache-busting ?v=) always loads.
    const cacheHeaders = {};
    if (path.basename(file) === 'sw.js') {
      // Service worker: must revalidate every load or updates never propagate.
      cacheHeaders['Cache-Control'] = 'no-cache';
    } else if (ext === '.css' || ext === '.js') {
      // Versioned via ?v= in the HTML — safe to cache immutably for a year.
      // (Always bump the ?v= query when changing an asset.)
      cacheHeaders['Cache-Control'] = 'public, max-age=31536000, immutable';
    } else if (ext === '.html') {
      cacheHeaders['Cache-Control'] = 'no-cache';
    } else if (ext === '.webmanifest') {
      cacheHeaders['Cache-Control'] = 'public, max-age=3600';
    }
    // Embeddable widget pages are thin iframe shells (meant to be embedded on
    // other sites, not indexed as standalone pages) — keep them out of search.
    if (path.relative(PUBLIC_DIR, file).replace(/\\/g, '/').startsWith('embed/')) {
      cacheHeaders['X-Robots-Tag'] = 'noindex, nofollow';
    }
    sendRaw(res, data, MIME[ext] || 'application/octet-stream', req, 200, cacheHeaders);
  });
}

async function handleApi(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]

  if (url.pathname === '/api/symbols') {
    // schedulerInfo carries the client refresh contract: pollIntervalMs (tick
    // cadence) and pollActive (data may still change today — session + EOD
    // capture window). Widgets use it to align their refresh with the server.
    const info = store.schedulerInfo();
    return sendJson(res, { symbols: store.getSymbols(), marketOpen: store.isMarketOpen(), pollActive: info.pollActive, pollIntervalMs: info.pollIntervalMs }, 200, req, 300);
  }

  if (url.pathname === '/api/quotes') {
    const quotes = await store.getQuotes();
    let arr = Object.values(quotes);
    // Restrict to actively-traded companies unless ?all=1 is requested.
    if (url.searchParams.get('all') !== '1') {
      const active = new Set(store.getSymbols());
      arr = arr.filter((q) => active.has(q.symbol));
    }
    arr.sort((a, b) => (b.value || 0) - (a.value || 0));
    // Closed market: the snapshot is final until the next session, so the edge
    // may hold it far longer than the 60 s a live session needs.
    return sendJson(res, { quotes: arr, marketOpen: store.isMarketOpen(), pollActive: store.schedulerInfo().pollActive, lastPoll: store.lastPoll }, 200, req, store.isMarketOpen() ? 60 : 900);
  }

  if (url.pathname === '/api/sparks') {
    // Full-resolution sparkline series for every active symbol, in one cached
    // response. MSE history is end-of-day only, so this is stable within a
    // session — the client (and the CDN edge) can hold on to it, and the page
    // preloads it in <head> so it is usually already in flight before app.js
    // runs. Shape: { asOf, series: { SYM: [closes...] } } — no dates, because a
    // sparkline only needs the shape.
    const sparks = store.getSparks();
    const series = {};
    for (const sym of store.getSymbols()) {
      const s = sparks.series[sym];
      if (s && s.length > 1) series[sym] = s;
    }
    return sendJson(res, { asOf: sparks.asOf, series }, 200, req, 1800, 300);
  }

  if (url.pathname === '/api/indices') {
    const all = await store.getIndices();
    return sendJson(res, { MBI10: all.MBI10 || null, OMB: all.OMB || null }, 200, req, 60);
  }

  const m = url.pathname.match(/^\/api\/history\/([^/]+)$/);
  if (m) {
    const sym = decodeURIComponent(m[1]);
    let rows = await store.getHistory(sym);
    const range = url.searchParams.get('range');
    if (range === '1M') rows = rows.slice(-22);
    else if (range === '3M') rows = rows.slice(-66);
    else if (range === '6M') rows = rows.slice(-132);
    else if (range === '1Y') rows = rows.slice(-252);
    // ALL can be 25 years (~6k daily bars). The card chart draws one line
    // series per direction change, so a full range meant thousands of series
    // and a frozen tab, on top of an ~800KB payload. The long view is
    // aggregated to month-end: the same shape tells the same story in ~310
    // points, the close is the month's last trade and volume is summed.
    else if (range === 'ALL') {
      rows = monthBuckets(rows);
      return sendJson(res, { symbol: sym, rows, agg: 'month' }, 200, req, 60);
    }
    return sendJson(res, { symbol: sym, rows }, 200, req, 60);
  }

  const q = url.pathname.match(/^\/api\/quote\/([^/]+)$/);
  if (q) {
    const sym = decodeURIComponent(q[1]);
    // Special case: indices (MBI10 / OMB) — served from the indices store.
    if (sym === 'MBI10' || sym === 'OMB') {
      const indices = await store.getIndices();
      const idx = indices[sym];
      if (idx) {
        // Absolute daily change from the index's own history (last vs previous
        // close) — the MSE index page only exposes the % change sometimes.
        let dailyChange = null;
        try {
          const rows = (await store.getHistory(sym)).filter((r) => r.last != null);
          if (rows.length >= 2) {
            dailyChange = +(rows[rows.length - 1].last - rows[rows.length - 2].last).toFixed(2);
          }
        } catch (e) { /* keep null — head falls back to 0 */ }
        return sendJson(res, {
          symbol: sym,
          name: sym === 'OMB' ? 'OMB Index' : 'MBI10 Index',
          lastPrice: idx.value,
          changePct: idx.changePct,
          dailyChange,
          avgPrice: null,
          minPrice: null,
          maxPrice: null,
          volume: null,
          value: null,
          trades: null,
          week52Max: null,
          week52Min: null,
        }, 200, req, 60);
      }
    }
    const quotes = await store.getQuotes();
    return sendJson(res, quotes[sym] || { symbol: sym, error: 'no data' }, 200, req, 60);
  }

  const bf = url.pathname.match(/^\/api\/backfill\/([^/]+)$/);
  if (bf) {
    if (!needAdmin(url, req, res)) return;
    const sym = decodeURIComponent(bf[1]);
    const days = parseInt(url.searchParams.get('days') || '365', 10);
    const rows = await store.backfillHistory(sym, days);
    return sendJson(res, { symbol: sym, count: rows.length });
  }

  const bfDeep = url.pathname.match(/^\/api\/backfill-deep$/);
  if (bfDeep) {
    const viaKey = DEEP_KEY && url.searchParams.get('key') === DEEP_KEY;
    if (!viaKey && !needAdmin(url, req, res)) return;
    // One bounded step of the one-time deep-history migration. Long scrapes do
    // not fit a request, so this reports where the cursor stopped and the
    // caller (or the cron below) repeats it until done:true.
    const budget = Math.min(Math.max(parseInt(url.searchParams.get('budget') || '20000', 10) || 20000, 2000), 60000);
    const out = await store.deepBackfillStep({ budgetMs: budget });
    return sendJson(res, out);
  }

  const bfIdx = url.pathname.match(/^\/api\/backfill-index\/([^/]+)$/);
  if (bfIdx) {
    if (!needAdmin(url, req, res)) return;
    const code = decodeURIComponent(bfIdx[1]);
    const rows = await store.backfillIndexHistory(code);
    return sendJson(res, { code, count: rows.length });
  }

  const bfAll = url.pathname.match(/^\/api\/backfill-all$/);
  if (bfAll) {
    if (!needAdmin(url, req, res)) return;
    // Runs in the background (full scrape takes minutes — far beyond any
    // platform's request cap). Poll /api/job/{id} for progress.
    const job = store.startBackfillAllJob();
    return sendJson(res, { ok: true, job: job.id, total: job.total });
  }

  const jm = url.pathname.match(/^\/api\/job\/([^/]+)$/);
  if (jm) {
    if (!needAdmin(url, req, res)) return;
    const job = store.getJob(decodeURIComponent(jm[1]));
    if (!job) return sendJson(res, { error: 'unknown job' }, 404);
    return sendJson(res, job);
  }

  if (url.pathname === '/api/dividends') {
    const dividends = await store.computeDividends();
    return sendJson(res, { dividends, count: dividends.length }, 200, req, 300);
  }

  if (url.pathname === '/api/push/key') {
    // VAPID public key for the client to subscribe. `enabled` is only true when
    // the server can actually send (web-push installed + both VAPID keys set) —
    // the client hides the bell otherwise. null key → not configured.
    // Short edge TTL so a just-configured key is not served stale.
    return sendJson(res, { key: process.env.VAPID_PUBLIC_KEY || null, enabled: !!store.pushEnabled }, 200, req, 60);
  }

  if (url.pathname === '/api/push/status') {
    // Diagnostics (no PII): is push configured, and how many subscriptions exist?
    let subscriptions = 0;
    try { subscriptions = await store.countPushSubscriptions(); } catch (e) { /* ignore */ }
    return sendJson(res, { enabled: !!store.pushEnabled, subscriptions }, 200, req, 0);
  }

  if (url.pathname === '/api/cron/movers') {
    // Daily job (Vercel Cron, see vercel.json): refresh the official movers and
    // send the day's notification. When CRON_SECRET is set, Vercel sends it as
    // `Authorization: Bearer <secret>` — reject anything else.
    const secret = process.env.CRON_SECRET;
    if (secret && req.headers['authorization'] !== `Bearer ${secret}`) {
      return sendJson(res, { error: 'forbidden' }, 403);
    }
    try {
      await store.moversTick();
      return sendJson(res, { ok: true, enabled: !!store.pushEnabled, subscriptions: await store.countPushSubscriptions() }, 200, req, 0);
    } catch (e) {
      return sendJson(res, { error: e.message }, 500);
    }
  }

  if (url.pathname === '/api/cron/fx') {
    // Daily NBRM rate list, in its own invocation: the upstream fetch can take
    // several seconds and a fire-and-forget start is exactly what a serverless
    // freeze cuts in half, leaving the €/$ chip empty.
    const secret = process.env.CRON_SECRET;
    if (secret && req.headers['authorization'] !== `Bearer ${secret}`) {
      return sendJson(res, { error: 'forbidden' }, 403);
    }
    try {
      await maybeRefreshFX();
      const fx = await getFX();
      return sendJson(res, { ok: !!fx.eur, ...fx }, fx.eur ? 200 : 500, req, 0);
    } catch (e) {
      return sendJson(res, { error: e.message }, 500);
    }
  }

  if (url.pathname === '/api/cron/backfill') {
    // The daily bars. Nothing scheduled this before, so every symbol's history
    // froze at the last manual run while quotes kept polling — the cards drew a
    // chart weeks behind their own price. Budgeted + cursor in meta: one run
    // usually covers all symbols, a slow one resumes on the next invocation.
    //
    // This work has to happen INSIDE the invocation that answers the request.
    // Background work started after a response is best-effort on serverless —
    // the boot poll kicks the same walk off and is frozen mid-flight often
    // enough that history lagged two sessions behind the quotes. Hence the
    // 20 s budget (maxDuration in vercel.json keeps the function alive for it)
    // and a 14-day window instead of 60: the same rows minus the payload that
    // the deeper backfills already own.
    const secret = process.env.CRON_SECRET;
    if (secret && req.headers['authorization'] !== `Bearer ${secret}`) {
      return sendJson(res, { error: 'forbidden' }, 403);
    }
    try {
      const out = await store.dailyBackfillStep({ budgetMs: 20000, concurrency: 8, days: 14 });
      return sendJson(res, { ok: true, ...out }, 200, req, 0);
    } catch (e) {
      return sendJson(res, { error: e.message }, 500);
    }
  }

  if (url.pathname === '/api/cron/index-history') {
    // Its own invocation: 44 year-pages at ~220 ms each do not fit beside the
    // symbol walk in one function, and starving it left MBI10 at two years.
    const secret = process.env.CRON_SECRET;
    if (secret && req.headers['authorization'] !== `Bearer ${secret}`) {
      return sendJson(res, { error: 'forbidden' }, 403);
    }
    try {
      return sendJson(res, { ok: true, ...(await store.deepIndexBackfillStep({ budgetMs: 9000, concurrency: 2 })) }, 200, req, 0);
    } catch (e) {
      return sendJson(res, { error: e.message }, 500);
    }
  }

  if (url.pathname === '/api/cron/macro') {
    // Weekly: four MakStat tables, ~8s apart because the API 429s on bursts.
    // The result is cached in meta['macro']; /api/macro and /makro read it.
    const secret = process.env.CRON_SECRET;
    if (secret && req.headers['authorization'] !== 'Bearer ' + secret) {
      return sendJson(res, { error: 'forbidden' }, 403);
    }
    try {
      const m = await store.refreshMacro();
      return sendJson(res, { ok: true, series: Object.keys(m.series), errors: m.errors }, 200, req, 0);
    } catch (e) {
      return sendJson(res, { error: e.message }, 500);
    }
  }

  if (url.pathname === '/api/cron/deep-history') {
    // One-time migration to MSE's full history (see store.deepBackfillStep).
    // Bounded per run so it fits a function timeout; it resumes from meta.
    const secret = process.env.CRON_SECRET;
    if (secret && req.headers['authorization'] !== `Bearer ${secret}`) {
      return sendJson(res, { error: 'forbidden' }, 403);
    }
    try {
      // Indices FIRST: 46 year-pages finish in ~300 ms, and running them after
      // the symbol walk meant the function's time limit was already spent — the
      // index year pages never ran and MBI10 stayed at two years. Symbols then
      // take the rest of the budget.
      const indices = await store.deepIndexBackfillStep({ budgetMs: 2500 });
      const symbols = await store.deepBackfillStep({ budgetMs: 5500 });
      return sendJson(res, { ok: true, indices, symbols }, 200, req, 0);
    } catch (e) {
      return sendJson(res, { error: e.message }, 500);
    }
  }

  if (url.pathname === '/api/push/subscribe' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const sub = body && body.subscription;
      if (!sub || typeof sub.endpoint !== 'string' || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) {
        return sendJson(res, { error: 'invalid subscription' }, 400);
      }
      const saved = {
        endpoint: sub.endpoint,
        keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
        lang: body.lang === 'en' ? 'en' : 'mk',
        watchlist: Array.isArray(body.watchlist)
          ? body.watchlist.filter((s) => typeof s === 'string' && /^[A-Z0-9]+$/.test(s)).slice(0, 100)
          : [],
      };
      await store.savePushSubscription(saved);
      log.info(`push subscribe (${saved.lang}, ${saved.watchlist.length} watchlist) ok=${!!store.pushEnabled}`);
      // Immediate confirmation so the user sees the pipeline works right away
      // (the real daily notification only fires after the session close).
      store.sendTestPush({ endpoint: saved.endpoint, keys: saved.keys }, saved.lang).catch(() => {});
      return sendJson(res, { ok: true, confirmed: true }, 200);
    } catch (e) {
      return sendJson(res, { error: e.message }, 400);
    }
  }

  if (url.pathname === '/api/push/unsubscribe' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      if (body && typeof body.endpoint === 'string') await store.removePushSubscription(body.endpoint);
      return sendJson(res, { ok: true }, 200);
    } catch (e) {
      return sendJson(res, { error: e.message }, 400);
    }
  }

  if (url.pathname === '/api/movers') {
    // Official MSE homepage movers panels (Добитници/Губитници/Најтргувани),
    // scraped by the scheduler. null (no-store) when nothing is stored yet —
    // clients then keep their own computed fallback instead of showing empty
    // cards (a real panel may legitimately be empty, e.g. "Нема добитници").
    const movers = await store.getMovers();
    return sendJson(res, movers, 200, req, movers ? 60 : 0);
  }

  if (url.pathname === '/api/fx') {
    // NBRM daily middle rates (EUR/USD), refreshed once per day server-side.
    // The scheduler primes this fire-and-forget at boot, which a serverless
    // invocation can freeze mid-fetch, so the reader also drives it. NBRM can
    // take several seconds from a Frankfurt function, hence the 15 s budget;
    // the guard inside makes every call after the first one a cheap no-op.
    await withTimeoutMs(maybeRefreshFX(), 15000, 'fx refresh').catch(() => {});
    const fx = await getFX();
    return sendJson(res, fx, 200, req, 3600);
  }

  if (url.pathname === '/api/fx/list') {
    // Full cached NBRM list (middle rates) — same daily fetch, no extra scrape.
    const data = await getFXList();
    return sendJson(res, data, 200, req, 3600);
  }

  if (url.pathname === '/api/market') {
    // Trading session state + hours + next non-trading day (for the popover).
    return sendJson(res, marketInfo(), 200, req, 300);
  }

  if (url.pathname === '/api/macro') {
    // Macro series from MakStat, refreshed weekly by /api/cron/macro. Cached
    // hard: the office publishes once a month. If nothing is stored yet the
    // request refreshes it itself (one shared promise, never parallel) — the
    // page must not wait a week for the cron, and an empty payload is never
    // cached (see isEmptyPayload).
    try {
      let m = await store.getMacro();
      if (!m || !m.series || !Object.keys(m.series).length) {
        if (!macroRefreshInFlight) {
          macroRefreshInFlight = store.refreshMacro().finally(() => { macroRefreshInFlight = null; });
        }
        try { m = await macroRefreshInFlight; } catch (e) { log.warn('macro self-heal: ' + e.message); }
      }
      return sendJson(res, m || { series: {}, updatedAt: null }, 200, req, 3600, 1800);
    } catch (e) {
      return sendJson(res, { error: e.message }, 500);
    }
  }

  if (url.pathname === '/api/version') {
    return sendJson(res, { version: PKG.version }, 200, req, 3600);
  }

  const bfFin = url.pathname.match(/^\/api\/backfill-financials$/);
  if (bfFin) {
    if (!needAdmin(url, req, res)) return;
    // Warm-up job: scrapes financial tables for all symbols (24h TTL skips
    // fresh ones). Poll /api/job/{id} for progress.
    const job = store.startFinancialsBackfillJob();
    return sendJson(res, { ok: true, job: job.id, total: job.total });
  }

  if (url.pathname === '/api/backfill-companies') {
    if (!needAdmin(url, req, res)) return;
    // Scrapes each issuer's official website from the MSE symbol page
    // (monthly TTL; ?force=1 re-checks everything). Poll /api/job/{id}.
    const force = url.searchParams.get('force') === '1';
    const job = store.startCompaniesBackfillJob({ force });
    return sendJson(res, { ok: true, job: job.id, total: job.total, force });
  }

  if (url.pathname === '/api/backfill-favicons') {
    if (!needAdmin(url, req, res)) return;
    // Crawls each official site for its real favicon and stores the bytes
    // (self-hosted; ?force=1 re-crawls everything). Poll /api/job/{id}.
    const force = url.searchParams.get('force') === '1';
    const job = await store.startFaviconBackfillJob({ force });
    return sendJson(res, { ok: true, job: job.id, total: job.total, force });
  }

  if (url.pathname === '/api/admin/push-test') {
    // Admin broadcast to every active push subscriber.
    //   (default)        → a "test" notification
    //   ?type=movers      → the current day's movers recap (bypasses the daily dedupe)
    // GET or POST; admin only (?token= or x-admin-token when ADMIN_TOKEN set).
    if (!needAdmin(url, req, res)) return;
    try {
      const result = url.searchParams.get('type') === 'movers'
        ? await store.broadcastMovers()
        : await store.broadcastPush();
      return sendJson(res, { ok: !result.error, ...result }, 200);
    } catch (e) {
      return sendJson(res, { error: e.message }, 500);
    }
  }

  const favRoute = url.pathname.match(/^\/api\/favicon\/([A-Za-z0-9]+)$/);
  if (favRoute) {
    // Self-hosted favicon bytes (PNG/ICO/SVG etc.) stored by the backfill job.
    // Favicons rarely change — long cache; a 404 (no favicon) is not cached so
    // the client's monogram fallback kicks in on the next visit too.
    const fav = await db.getFavicon(decodeURIComponent(favRoute[1]).toUpperCase());
    if (fav && fav.data && fav.data.length) {
      // 30 days: the client URL is version-busted with ?v={favv} (fetched_at),
      // so a re-crawl naturally produces a fresh URL — long max-age is free.
      const headers = { 'Content-Type': fav.type, 'Cache-Control': 'public, max-age=2592000, s-maxage=2592000, immutable' };
      sendRaw(res, Buffer.isBuffer(fav.data) ? fav.data : Buffer.from(fav.data), fav.type, req, 200, headers);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
    return res.end();
  }

  if (url.pathname === '/api/companies') {
    // symbol -> { website } map used by the client to render favicon logos.
    const map = await store.getCompanies();
    return sendJson(res, { companies: map, count: Object.keys(map).length }, 200, req, 3600);
  }

  if (url.pathname === '/api/history') {
    // Batch history: /api/history?symbols=ALK,ADIN,GRNT&range=1Y
    // fields=close → sparkline mode: one number per day, no dates, no OHLCV.
    // The batch fallback was 664 KB of the dashboard's 864 KB cold load, all of
    // it to draw 64×24 canvases that only read `last`.
    const syms = (url.searchParams.get('symbols') || '').split(',').filter(Boolean);
    const range = url.searchParams.get('range') || '1Y';
    const closeOnly = url.searchParams.get('fields') === 'close';
    const pairs = await Promise.all(syms.map(async (sym) => [sym, await store.getHistory(sym)]));
    const queries = {};
    for (const [sym, allRows] of pairs) {
      let rows = allRows;
      if (range === '1M') rows = rows.slice(-22);
      else if (range === '3M') rows = rows.slice(-66);
      else if (range === '6M') rows = rows.slice(-132);
      else if (range === '1Y') rows = rows.slice(-252);
      queries[sym] = closeOnly ? rows.map((r) => ({ last: r.last })) : rows;
    }
    // MSE history is end-of-day, so the batch is stable within a session.
    return sendJson(res, { queries }, 200, req, 1800, 300);
  }

  if (url.pathname === '/api/refresh') {
    if (!needAdmin(url, req, res)) return;
    // Fire-and-forget: a full poll takes ~60s+, beyond request caps.
    store.pollQuotes()
      .then(() => store.pollIndices())
      .catch((e) => log.error(`manual refresh error: ${e.message}`));
    return sendJson(res, { ok: true, started: true, lastPoll: store.lastPoll });
  }

  if (url.pathname === '/api/logs') {
    if (!needAdmin(url, req, res)) return;
    const n = Math.min(parseInt(url.searchParams.get('n') || '50', 10) || 50, 500);
    return sendJson(res, { lines: log.getRecent(n) });
  }

  if (url.pathname === '/api/ratings') {
    const ratings = await store.computeRatings();
    return sendJson(res, { ratings });
  }

  const fin = url.pathname.match(/^\/api\/financials\/([^/]+)$/);
  if (fin) {
    const sym = decodeURIComponent(fin[1]);
    const data = await store.getFinancials(sym);
    return sendJson(res, { symbol: sym, ...data });
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'unknown api' }));
}

// ---- SSR pages (crawlable, no JS required) ----
let HOME_HTML = null;
try {
  HOME_HTML = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
} catch (e) {
  log.error(`index.html read failed: ${e.message}`);
}

// ---- FAQ (parsed from the human-written markdown at boot) ----
// Format: "## Section" headings, "**Question?**" lines, following paragraphs
// are the answer. A paragraph is one or more consecutive non-empty lines —
// markdown soft-wraps long text across lines, so joined lines flow as a single
// paragraph instead of one <p> per line (which broke sentences mid-word).
let FAQ_SECTIONS = [];
try {
  const md = fs.readFileSync(path.join(__dirname, 'berza-akcii-prasanja-odgovori.md'), 'utf8');
  let section = null;
  let question = null;
  let paragraphs = [];
  let para = [];
  const flushPara = () => {
    if (question && para.length) paragraphs.push(para.join(' ').trim());
    para = [];
  };
  const flushAnswer = () => {
    flushPara();
    if (question && section && paragraphs.length) {
      section.items.push({ q: question, a: paragraphs.join('\n\n') });
    }
    question = null;
    paragraphs = [];
  };
  const flushSection = () => {
    flushAnswer();
    if (section && section.items.length) FAQ_SECTIONS.push(section);
    section = null;
  };
  for (const raw of md.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) { flushPara(); continue; } // blank line ends the paragraph
    if (line.startsWith('## ')) {
      flushSection();
      section = { title: line.slice(3).trim(), items: [] };
    } else if (line.startsWith('**') && line.endsWith('**')) {
      flushAnswer();
      question = line.slice(2, -2).trim();
    } else if (question) {
      para.push(line);
    }
  }
  flushSection();
  const total = FAQ_SECTIONS.reduce((n, s) => n + s.items.length, 0);
  log.info(`FAQ loaded: ${FAQ_SECTIONS.length} sections, ${total} questions`);
} catch (e) {
  log.error(`FAQ markdown read failed: ${e.message}`);
}

async function sendHome(req, res) {
  let html = HOME_HTML;
  if (html) {
    try {
      const quotes = Object.values(await store.getQuotes());
      const rows = ssrQuoteRows(quotes, 13);
      if (rows) html = html.replace('<tbody id="quotesBody"></tbody>', `<tbody id="quotesBody">\n${rows}\n</tbody>`);
      // First-paint payload: the client seeds its caches from this, so the table
      // AND the movers strip are complete before any fetch starts.
      try {
        const boot = {
          quotes,
          movers: await store.getMovers(),
          indices: await store.getIndices(),
          marketOpen: store.isMarketOpen(),
          pollActive: store.schedulerInfo().pollActive,
          lastPoll: store.lastPoll,
        };
        html = html.replace('</body>', `<script>window.__BOOT=${JSON.stringify(boot).replace(/</g, '\\u003c')};</script>\n</body>`);
      } catch (e) { /* the client still has its fetches */ }
      // The version the footer should show even if /api/version never answers.
      // app.js used to carry a stale literal fallback.
      html = html.replace('<head>', `<head>\n<script>window.__APP_VERSION=${JSON.stringify(PKG.version)};</script>`);
    } catch (e) { /* serve the shell */ }
  }
  if (!html) return sendFile(res, path.join(PUBLIC_DIR, 'index.html'), req);
  return sendRaw(res, Buffer.from(html), 'text/html; charset=utf-8', req, 200, { 'Cache-Control': 'no-cache' });
}

// MSE dates are M/D/YYYY (no zero padding, so Date.parse is not an option).
// The grouping key is YYYYMM; each bucket keeps its last trading bar's date and
// close, and sums the volume of every bar inside it.
function monthBuckets(rows) {
  const keyOf = (d) => {
    const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(d || '').trim());
    return m ? Number(m[3]) * 100 + Number(m[1]) : null;
  };
  const out = [];
  let cur = null, curKey = null;
  for (const r of rows) {
    const k = keyOf(r.date);
    if (k == null) continue;
    if (k !== curKey) {
      cur = { date: r.date, last: r.last, volume: r.volume || 0 };
      out.push(cur);
      curKey = k;
    } else {
      cur.date = r.date;
      cur.last = r.last;
      cur.volume = (cur.volume || 0) + (r.volume || 0);
    }
  }
  return out;
}

async function renderSymbolPage(sym) {
  const quotes = await store.getQuotes();
  let q = quotes[sym];
  if (!q && (sym === 'MBI10' || sym === 'OMB')) {
    const idx = (await store.getIndices())[sym];
    if (idx) q = { symbol: sym, name: (sym === 'OMB' ? 'OMB Index' : 'MBI10 Index'), lastPrice: idx.value, changePct: idx.changePct, segment: 'Индекс' };
  }
  if (!q || !q.symbol || q.error) return null;
  const name = q.name || sym;
  // Index pages get the chart alone (no stat grids / data / analysis tabs),
  // mirroring the dashboard company modal.
  const isIndex = sym === 'MBI10' || sym === 'OMB' ||
    /индекс|index/i.test(q.segment || '') || /index/i.test(q.name || '');
  const byDate = (a, b) => new Date(a.date) - new Date(b.date);
  const fullHistory = ((await store.getHistory(sym)) || []).filter((r) => r.last != null).sort(byDate);
  let fin = null;
  try { fin = await store.getFinancials(sym); } catch (e) { log.error(`/s/${sym} financials: ${e.message}`); }
  if (!fin) fin = { financialData: null, financialRatios: null };
  let mbi10Rows = [];
  if (!isIndex) {
    try { mbi10Rows = ((await store.getHistory('MBI10')) || []).filter((r) => r.last != null).sort(byDate); }
    catch (e) { /* risk metrics simply stay out of the analysis */ }
  }
  const allQuotes = Object.values(quotes);
  const hasFinData = !!(fin.financialData && fin.financialData.rows && fin.financialData.rows.length);
  const hasRatios = !!(fin.financialRatios && fin.financialRatios.rows && fin.financialRatios.rows.length);

  // Chart header, pre-rendered for the default 1Y range (the inline script
  // refreshes these when the range changes) — same math as the modal.
  const tsOf = (d) => new Date(d).getTime();
  const y1 = fullHistory.slice(-252);
  const y1first = y1.length ? y1[0].last : null;
  const y1last = y1.length ? y1[y1.length - 1].last : null;
  const y1chg = (y1first && y1last) ? ((y1last - y1first) / y1first) * 100 : null;
  const asOf = fullHistory.length
    ? `${FinView.T('as_of')} ${FinView.fmtDate(tsOf(fullHistory[fullHistory.length - 1].date))} · ${FinView.T('eod_note')}` : '';
  const logoHtml = `<span class="h1-logo">${CoLogo.icon(sym, name, q.site, 30, q.fav, q.favv)}</span>`;
  const rangeBtn = (r) => `<button type="button" data-r="${r}"${r === '1Y' ? ' class="active"' : ''}>${FinView.T('range_' + r.toLowerCase())}</button>`;
  const FIN_PANEL = { chart: 'finTabChart', data: 'finTabData', ratios: 'finTabRatios', analysis: 'finTabAnalysis' };
  const finTab = (tab, label, hidden) => {
    const pid = FIN_PANEL[tab];
    const active = tab === 'chart';
    return `<button type="button" id="${pid}-tab" class="fin-tab${active ? ' active' : ''}${hidden ? ' hidden' : ''}" data-tab="${tab}" role="tab" aria-selected="${active}" aria-controls="${pid}"${active ? '' : ' tabindex="-1"'}>${label}</button>`;
  };
  const emptyNote = (key) => `<div class="muted" style="padding:20px;text-align:center">${FinView.T(key)}</div>`;

  const chartPanel = fullHistory.length > 1 ? `
<div id="finTabChart" class="fin-tab-panel" role="tabpanel" aria-labelledby="finTabChart-tab">
  <div class="chart-head">

    <div class="chart-price" id="chartPrice">${y1last != null ? fmtN(y1last) + ' MKD' : '—'}</div>
    <div class="chart-chg ${y1chg == null ? '' : y1chg >= 0 ? 'up' : 'down'}" id="chartChg">${y1chg == null ? '—' : `${y1chg >= 0 ? '+' : ''}${y1chg.toFixed(2)}%`}</div>
    <div class="chart-period" id="chartPeriod">${y1.length ? `${FinView.T('period_1y')} · ${FinView.fmtDate(tsOf(y1[0].date))} – ${FinView.fmtDate(tsOf(y1[y1.length - 1].date))}` : ''}</div>
  </div>
  <div class="range-btns" id="rangeBtns">${rangeBtn('1M')}${rangeBtn('3M')}${rangeBtn('6M')}${rangeBtn('1Y')}${rangeBtn('ALL')}</div>
  <div class="chart-box" id="companyChart"></div>
  <div class="chart-legend-note" id="chartLegend">${FinView.T('chart_legend')}</div>
</div>` : `
<div id="finTabChart" class="fin-tab-panel" role="tabpanel" aria-labelledby="finTabChart-tab">
  <div class="muted" style="padding:20px;text-align:center">Нема доволно податоци за график.</div>
</div>`;

  const analysisHtml = isIndex
    ? ''
    : FinView.buildAnalysisHTML(FinView.buildAnalysisData(q, fullHistory, fin, mbi10Rows, allQuotes));

  const bodyHtml = `
<p>${esc(name)} (${esc(sym)}) — последна цена <strong>${fmtN(q.lastPrice)} MKD</strong>,
промена <span class="${pctCls(q.changePct)}">${pctStr(q.changePct)}</span>.
Податоците се од Македонската берза (mse.mk), ажурирани на крај на трговска сесија.</p>
${FinView.companyHead(sym, q, logoHtml, asOf)}
${isIndex ? '' : FinView.statGrids(q)}
${isIndex ? chartPanel : `
<div id="finTabBar" class="fin-tab-bar" role="tablist" aria-label="Детали за компанијата">
  ${finTab('chart', FinView.T('tab_chart'))}
  ${finTab('data', FinView.T('tab_fin_data'), !hasFinData)}
  ${finTab('ratios', FinView.T('tab_ratios'), !hasRatios)}
  ${finTab('analysis', FinView.T('tab_analysis'))}
</div>
${chartPanel}
<div id="finTabData" class="fin-tab-panel hidden" role="tabpanel" aria-labelledby="finTabData-tab">
  <h2>Финансиски податоци</h2>
  ${hasFinData ? FinView.buildFinTable(fin.financialData, false) : emptyNote('fin_no_data')}
</div>
<div id="finTabRatios" class="fin-tab-panel hidden" role="tabpanel" aria-labelledby="finTabRatios-tab">
  <h2>Финансиски показатели</h2>
  ${hasRatios ? FinView.buildDividendSummary(fin) + FinView.buildFinTable(fin.financialRatios, true) : emptyNote('fin_no_ratios')}
</div>
<div id="finTabAnalysis" class="fin-tab-panel hidden" role="tabpanel" aria-labelledby="finTabAnalysis-tab">
  <h2>Анализа</h2>
  ${analysisHtml}
</div>`}
<script>
(function () {
  var sym = ${JSON.stringify(sym)};
  var bar = document.getElementById('finTabBar');
  var order = ['chart', 'data', 'ratios', 'analysis'];
  var panels = { chart: 'finTabChart', data: 'finTabData', ratios: 'finTabRatios', analysis: 'finTabAnalysis' };
  function activate(name) {
    if (bar) {
      var btns = bar.querySelectorAll('.fin-tab');
      for (var i = 0; i < btns.length; i++) {
        var on = btns[i].getAttribute('data-tab') === name;
        btns[i].classList.toggle('active', on);
        btns[i].setAttribute('aria-selected', on ? 'true' : 'false');
        btns[i].setAttribute('tabindex', on ? '0' : '-1');
      }
    }
    for (var j = 0; j < order.length; j++) {
      var p = document.getElementById(panels[order[j]]);
      if (p) p.classList.toggle('hidden', order[j] !== name);
    }
    if (name === 'chart') draw(cur);
  }
  if (bar) bar.addEventListener('click', function (e) {
    var b = e.target && e.target.closest ? e.target.closest('.fin-tab') : null;
    if (b && !b.classList.contains('hidden')) activate(b.getAttribute('data-tab'));
  });
  var box = document.getElementById('companyChart');
  var rangeBtns = document.getElementById('rangeBtns');
  var chart = null, cur = '1Y', lwcP = null;
  var MONTHS = ['јан', 'фев', 'мар', 'апр', 'мај', 'јун', 'јул', 'авг', 'сеп', 'окт', 'ное', 'дек'];
  var RANGE_L = { '1M': 'изминат месец', '3M': 'изминати 3 месеци', '6M': 'изминати 6 месеци', '1Y': 'измината година', 'ALL': 'сето време' };
  var RANGE_S = { '1M': '1М', '3M': '3М', '6M': '6М', '1Y': '1Г', 'ALL': 'Сите' };
  function fmt2(v) { return v == null || isNaN(v) ? '—' : Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
  function fmtD(ts) {
    try {
      var parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Skopje', day: '2-digit', month: '2-digit', year: 'numeric' }).formatToParts(new Date(ts));
      var g = function (t) { for (var i = 0; i < parts.length; i++) if (parts[i].type === t) return parts[i].value; return ''; };
      return g('day') + ' ' + MONTHS[Number(g('month')) - 1] + ' ' + g('year');
    } catch (e) { return ''; }
  }
  function setHead(rows, range) {
    var last = rows.length ? rows[rows.length - 1].last : null;
    var first = rows.length ? rows[0].last : null;
    var chg = (last != null && first) ? ((last - first) / first) * 100 : null;
    var el = document.getElementById('chartPrice');
    if (el) el.textContent = last != null ? fmt2(last) + ' MKD' : '—';
    el = document.getElementById('chartChg');
    if (el) {
      el.textContent = chg == null ? '—' : (chg >= 0 ? '+' : '') + chg.toFixed(2) + '%';
      el.className = 'chart-chg ' + (chg == null ? '' : chg >= 0 ? 'up' : 'down');
    }
    var avg = rows.length ? rows.reduce(function (s, r) { return s + r.last; }, 0) / rows.length : null;
    el = document.getElementById('avgPriceVal');
    if (el) el.textContent = avg != null ? fmt2(avg) : '—';
    el = document.getElementById('avgPriceLabel');
    if (el) el.textContent = 'Просечна цена · ' + (RANGE_S[range] || range);
    el = document.getElementById('chartPeriod');
    if (el) el.textContent = rows.length ? (RANGE_L[range] || range) + ' · ' + fmtD(new Date(rows[0].date).getTime()) + ' – ' + fmtD(new Date(rows[rows.length - 1].date).getTime()) : '';
    el = document.getElementById('asOf');
    if (el && rows.length) el.textContent = 'За ' + fmtD(new Date(rows[rows.length - 1].date).getTime()) + ' · податоци на крај на ден (последната трговска сесија)';
  }
  function loadLWC() {
    if (window.LightweightCharts) return Promise.resolve();
    if (lwcP) return lwcP;
    lwcP = new Promise(function (res, rej) {
      var s = document.createElement('script');
      s.src = 'https://cdn.jsdelivr.net/npm/lightweight-charts@4.1.3/dist/lightweight-charts.standalone.production.js';
      s.async = true;
      s.onload = function () { res(); };
      s.onerror = function () { lwcP = null; rej(new Error('lwc')); };
      document.head.appendChild(s);
    });
    return lwcP;
  }
  function draw(range) {
    cur = range;
    if (rangeBtns) {
      var bs = rangeBtns.querySelectorAll('button');
      for (var i = 0; i < bs.length; i++) bs[i].classList.toggle('active', bs[i].getAttribute('data-r') === range);
    }
    fetch('/api/history/' + encodeURIComponent(sym) + '?range=' + encodeURIComponent(range))
      .then(function (r) { return r.json(); })
      .then(function (d) {
        var rows = ((d && d.rows) || []).filter(function (x) { return x.last != null; });
        setHead(rows, range);
        if (!rows.length || !box) return;
        loadLWC().then(function () {
          if (!window.LightweightCharts || !window.W || !W.directionChart) return;
          if (chart) { try { chart.remove(); } catch (e) {} chart = null; }
          box.innerHTML = '';
          chart = W.directionChart(box, rows, { chartType: 'line', showVolume: true, height: 360 });
        }).catch(function () {});
      })
      .catch(function () {});
  }
  if (rangeBtns) rangeBtns.addEventListener('click', function (e) {
    var b = e.target && e.target.closest ? e.target.closest('button[data-r]') : null;
    if (b) draw(b.getAttribute('data-r'));
  });
  if (box) draw('1Y');
})();
</script>`;

  return pageShell({
    title: `${name} (${sym}) — цена, промена, 52 недели | MSE Berza`,
    description: `${name} (${sym}) на Македонската берза: последна цена ${fmtN(q.lastPrice)} MKD, промена ${pctStr(q.changePct)}, 52-неделен опсег, волумен и промет.`,
    canonical: `${SITE_URL}/s/${encodeURIComponent(sym)}`,
    h1: `${name} (${sym}) — цена и податоци од Македонската берза`,
    h1Html: `${logoHtml}${esc(name)} (${esc(sym)}) — цена и податоци од Македонската берза`,
    bodyHtml,
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'Corporation',
      name,
      tickerSymbol: sym,
      isin: q.isin || undefined,
      url: `${SITE_URL}/s/${encodeURIComponent(sym)}`,
    },
  });
}

// FAQ page — accordion (<details> is crawlable even when closed) + FAQPage
// JSON-LD so Google can show the questions directly in search results.
function renderFaqPage() {
  if (!FAQ_SECTIONS.length) {
    return pageShell({
      title: 'Прашања и одговори | MSE Berza',
      description: 'Најчести прашања за купување акции на Македската берза, дивиденди, данок и брокери.',
      canonical: `${SITE_URL}/prasanja`,
      h1: 'Прашања и одговори',
      bodyHtml: '<p>Содржината наскоро ќе биде достапна.</p>',
    });
  }
  const bodyHtml = FAQ_SECTIONS.map((sec, si) => {
    const items = sec.items.map((it, qi) => `
<details class="faq-item" id="q-${si + 1}-${qi + 1}">
  <summary>${esc(it.q)}</summary>
  <div class="faq-a">${it.a.split('\n\n').map((p) => `<p>${esc(p)}</p>`).join('')}</div>
</details>`).join('');
    return `<section class="faq-sec" id="sec-${si + 1}"><h2 class="faq-sec-title">${esc(sec.title)}</h2>${items}</section>`;
  }).join('\n');

  const toc = `<nav class="faq-toc" aria-label="Содржина">${FAQ_SECTIONS
    .map((sec, si) => `<a href="#sec-${si + 1}">${esc(sec.title)}</a>`).join('')}</nav>`;
  const intro = '<p class="faq-intro">Кратки и конкретни одговори на најчестите прашања за купување акции на Македонската берза, провизии, дивиденди, данок и брокери. Содржината е за едукација и не е инвестициски совет.</p>';

  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: FAQ_SECTIONS.flatMap((sec) => sec.items.map((it) => ({
      '@type': 'Question',
      name: it.q,
      acceptedAnswer: { '@type': 'Answer', text: it.a.split('\n\n').join(' ') },
    }))),
  };

  return pageShell({
    title: 'Прашања и одговори за берза и акции | MSE Berza',
    description: 'Како да купиш акција, колку е провизијата, кои фирми даваат дивиденда и како се плаќа данок — одговори на најчестите прашања за Македонската берза.',
    canonical: `${SITE_URL}/prasanja`,
    h1: 'Прашања и одговори',
    bodyHtml: intro + toc + bodyHtml,
    jsonLd,
  });
}

// /kursna-lista — full NBRM middle-rate list for the cached date (SEO: this is
// a high-volume MK search term). Data comes from the daily FX cache.
async function renderFxListPage() {
  const { list, date } = await getFXList();
  const fmtRate = (v) => (v == null ? '—' : Number(v).toLocaleString('en-US', { minimumFractionDigits: 4, maximumFractionDigits: 4 }));
  const dateLabel = (() => {
    const parts = String(date || '').split('-');
    return parts.length === 3 ? `${parts[2]}.${parts[1]}.${parts[0]}` : '—';
  })();
  // Rates are per `unit` of the currency. NBRM currently publishes every
  // currency with unit = 1, so there is no separate "Единица" column — a
  // non-1 unit (if NBRM ever adds one) is shown next to the currency name.
  const rows = list.map((c) => `<tr><td class="fx-cur">${esc(c.name || c.code)} <span class="fx-code">${esc(c.code)}</span>${c.unit && c.unit !== 1 ? ` <span class="fx-unit">за ${fmtN(c.unit, 0)}</span>` : ''}</td><td class="num">${fmtRate(c.mid)}</td></tr>`).join('\n');
  const bodyHtml = list.length
    ? `<p>Среден курс на Народната банка на Република Северна Македонија за <strong>${esc(dateLabel)}</strong>. Извор: <a href="https://www.nbrm.mk/kursna_lista.nspx" target="_blank" rel="noopener">НБРМ</a>.</p>
<table class="fx-table"><caption class="sr-only">Курсна листа на НБРМ</caption><thead><tr><th scope="col">Валута</th><th scope="col" class="num">Среден курс (денари)</th></tr></thead><tbody>${rows}</tbody></table>`
    : '<p>Податоците за курсната листа сè уште не се вчитани.</p>';
  return pageShell({
    title: `Курсна листа на НБРМ за ${esc(dateLabel)} | MSE Berza`,
    description: `Среден курс на еврото, доларот и уште 30 валути според НБРМ за ${dateLabel}.`,
    canonical: `${SITE_URL}/kursna-lista`,
    h1: 'Курсна листа на НБРМ',
    bodyHtml,
  });
}


// ---- macro page (/makro) ---------------------------------------------------
// The four MakStat series that make the exchange numbers mean something, plus
// the one number nobody else in MK publishes: MBI10's return after inflation.
const MK_MONTHS = ['јан.', 'фев.', 'мар.', 'апр.', 'мај', 'јун.', 'јул.', 'авг.', 'сеп.', 'окт.', 'ноем.', 'дек.'];

function mkNum(n, dec = 1) {
  if (n == null || isNaN(n)) return '—';
  const neg = n < 0;
  const parts = Math.abs(Number(n)).toFixed(dec).split('.');
  return (neg ? '−' : '') + parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, '.') + (dec ? ',' + parts[1] : '');
}

function periodLabel(p) {
  const m = /^(\d{4})M(\d{2})$/.exec(String(p || ''));
  if (m) return MK_MONTHS[Number(m[2]) - 1] + ' ' + m[1];
  const q = /^(\d{4})T(\d)$/.exec(String(p || ''));
  if (q) return ['I', 'II', 'III', 'IV'][Number(q[2]) - 1] + ' кв. ' + q[1];
  return String(p || '—');
}

function macroSpark(rows) {
  const pts = rows.slice(-60).map((r) => r.v);
  if (pts.length < 2) return '';
  const w = 132, h = 38, pad = 3;
  const min = Math.min.apply(null, pts), max = Math.max.apply(null, pts);
  const span = (max - min) || 1;
  const d = pts.map((v, i) => {
    const x = pad + (i * (w - 2 * pad)) / (pts.length - 1);
    const y = h - pad - ((v - min) / span) * (h - 2 * pad);
    return x.toFixed(1) + ',' + y.toFixed(1);
  });
  return '<svg class="mcard-spark" viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none" aria-hidden="true">'
    + '<path d="M' + d.join(' L') + '" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" /></svg>';
}

function macroCard(sp) {
  const l = sp.latest || {};
  const chg = l.chg == null ? null : (l.chg >= 0 ? '+' : '') + mkNum(l.chg, sp.decimals);
  const dir = l.chg == null ? '' : l.chg >= 0 ? 'up' : 'down';
  const unit = sp.unit === 'MKD' ? ' ден.' : ' %';
  return '<article class="mcard">'
    + '<div class="mcard-head"><h2>' + esc(sp.label) + '</h2><span class="mcard-freq">' + (sp.freq === 'Q' ? 'тримесечно' : 'месечно') + '</span></div>'
    + '<div class="mcard-val">' + mkNum(l.v, sp.decimals) + '<span class="mcard-unit">' + unit + '</span></div>'
    + '<div class="mcard-sub">' + periodLabel(l.p)
    + (chg ? ' · <span class="' + dir + '">' + chg + (sp.unit === 'MKD' ? ' ден.' : ' п.п.') + '</span>' : '')
    + '</div>'
    + macroSpark(sp.rows)
    + '<p class="mcard-desc">' + esc(sp.sub) + '</p>'
    + '</article>';
}

// MSE history dates arrive as M/D/YYYY; CPI periods are YYYYMmm. Both are
// handled here once, because guessing wrong silently produced a broken
// "— → —" note and an inflation figure from the wrong month.
function parseDay(value) {
  const str = String(value || '').trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str);
  if (m) return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(str);
  if (m) return new Date(Date.UTC(+m[3], +m[1] - 1, +m[2]));
  m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(str);
  if (m) return new Date(Date.UTC(+m[3], +m[2] - 1, +m[1]));
  const d = new Date(str);
  return isNaN(d.getTime()) ? null : d;
}

function periodOf(dateStr) {
  const d = parseDay(dateStr);
  return d ? d.getUTCFullYear() + 'M' + String(d.getUTCMonth() + 1).padStart(2, '0') : null;
}

// CPI is published a month or two behind the exchange. Walk back to the newest
// month that actually exists, and report which month was used so the page can
// say so instead of claiming a month that has not been published.
function resolveLevel(levels, period) {
  if (!period) return null;
  const parts = period.split('M');
  let y = Number(parts[0]);
  let m = Number(parts[1]);
  for (let i = 0; i < 36; i++) {
    const key = y + 'M' + String(m).padStart(2, '0');
    const hit = levels.get(key);
    if (hit != null) return { level: hit, period: key };
    m -= 1;
    if (m === 0) { m = 12; y -= 1; }
  }
  return null;
}

function shiftMonths(period, delta) {
  const parts = String(period).split('M');
  let total = Number(parts[0]) * 12 + (Number(parts[1]) - 1) + delta;
  const y = Math.floor(total / 12);
  const m = (total % 12) + 1;
  return y + 'M' + String(m).padStart(2, '0');
}

function dmy(value) {
  const d = parseDay(value);
  if (!d) return '—';
  return String(d.getUTCDate()).padStart(2, '0') + '.' + String(d.getUTCMonth() + 1).padStart(2, '0') + '.' + d.getUTCFullYear();
}

function realReturn(mbiRows, levels) {
  if (!mbiRows || mbiRows.length < 30 || !levels.size) return null;
  // MSE history dates are M/D/YYYY, so a string sort puts 9/9/2026 after
  // 11/10/2026 ('9' > '1'). Sort on the parsed day or the window ends in
  // September no matter what month it is.
  const day = (r) => { const d = parseDay(r.date); return d ? d.getTime() : 0; };
  const rows = mbiRows.slice().sort((a, b) => day(a) - day(b));
  const last = rows[rows.length - 1];
  const lastTs = parseDay(last.date);
  if (!lastTs) return null;
  let base = null;
  for (let i = rows.length - 1; i >= 0; i--) {
    const ts = parseDay(rows[i].date);
    if (ts && lastTs - ts >= 360 * 24 * 3600 * 1000) { base = rows[i]; break; }
  }
  if (!base || !base.last || !last.last) return null;

  const nominal = last.last / base.last - 1;
  // Inflation must be the published year-on-year figure: the resolved month
  // against the same month a year earlier. Comparing the resolved month with
  // whatever month the base row happened to fall in mixes two different yoy
  // rates and produced a 3,0% that matched no published number.
  const nowRes = resolveLevel(levels, periodOf(last.date));
  if (!nowRes) return null;
  const prevRes = resolveLevel(levels, shiftMonths(nowRes.period, -12));
  if (!prevRes) return null;
  const infl = nowRes.level / prevRes.level - 1;
  return { from: base.date, to: last.date, nominal, infl, real: (1 + nominal) / (1 + infl) - 1, cpiPeriod: nowRes.period };
}

async function renderMacroPage() {
  let macro = null;
  try { macro = await store.getMacro(); } catch (e) { log.warn('macro page: ' + e.message); }
  const series = (macro && macro.series) || {};
  const cpi = series.cpi || null;
  const levels = cpi ? macroLib.cpiLevels(cpi.rows) : new Map();

  let rr = null;
  try { rr = realReturn((await store.getHistory('MBI10')) || [], levels); } catch (e) { log.warn('macro real return: ' + e.message); }

  const sign = (v) => (v >= 0 ? '+' : '') + mkNum(v, 1) + '%';
  const hero = rr ? '<section class="macro-hero" aria-label="MBI10 наспроти инфлацијата">'
    + '<h2>MBI10 по инфлација</h2>'
    + '<p class="macro-hero-lead">Колку вредел приносот на индексот откако ќе се одземе растот на цените — последните 12 месеци.</p>'
    + '<div class="macro-hero-grid">'
    + '<div class="mh-item"><span>Номинален принос</span><strong class="' + (rr.nominal >= 0 ? 'up' : 'down') + '">' + sign(rr.nominal * 100) + '</strong></div>'
    + '<div class="mh-item"><span>Инфлација (CPI)</span><strong>' + sign(rr.infl * 100) + '</strong></div>'
    + '<div class="mh-item mh-real"><span>Реален принос</span><strong class="' + (rr.real >= 0 ? 'up' : 'down') + '">' + sign(rr.real * 100) + '</strong></div>'
    + '</div>'
    + '<p class="macro-hero-note">' + dmy(rr.from) + ' → ' + dmy(rr.to) + ' · CPI за ' + periodLabel(rr.cpiPeriod) + ' (последен објавен)</p>'
    + '</section>' : '';

  const cards = ['cpi', 'gdp', 'ipi', 'wage']
    .map((k) => (series[k] && series[k].latest ? macroCard(series[k]) : ''))
    .filter(Boolean)
    .join('');

  let updated = null;
  if (macro && macro.updatedAt) {
    const d = new Date(macro.updatedAt);
    updated = d.getDate() + '.' + (d.getMonth() + 1) + '.' + d.getFullYear();
  }

  const bodyHtml = hero
    + (cards
      ? '<section class="macro-grid" aria-label="Макро показатели">' + cards + '</section>'
      : '<p>Податоците од Државниот завод за статистика сè уште не се вчитани — освежувањето е еднаш неделно.</p>')
    + '<p class="macro-source">Извор: <a href="https://makstat.stat.gov.mk/PXWeb/pxweb/mk/MakStat/" target="_blank" rel="noopener">Државен завод за статистика (MakStat)</a>'
    + (updated ? ' · ажурирано ' + updated : '')
    + ' · серијата се освежува неделно, објавувањето е месечно.</p>'
    + '<p>Инфлацијата е годишна промена на трошоците на животот (ECOICOP, вкупно). БДП е реален раст по волуменски индекс. Индустриското производство е годишна промена на индексот (2021 = 100). Платата е просечна месечна нето-плата по вработен, во денари.</p>';

  return pageShell({
    title: 'Макро показатели: инфлација, БДП, плати | MSE Berza',
    description: 'Инфлација, реален раст на БДП, индустриско производство и просечна нето-плата во Северна Македонија — и колку изнесува приносот на MBI10 по инфлација.',
    canonical: SITE_URL + '/makro',
    h1: 'Макро показатели',
    bodyHtml,
  });
}

const TRUST_PAGES = {
  '/za-nas': {
    title: 'За нас | MSE Berza',
    h1: 'За MSE Berza',
    description: 'MSE Berza — независен преглед на податоците од Македонската берза (mse.mk) со котации, графици и дивиденди.',
    body: [
      'MSE Berza е независна, некомерцијална алатка што ги прикажува јавно достапните податоци од Македонската берза (mse.mk) на едно место: котации на сите активни компании, историски движења, дивиденди и основни показатели.',
      'Целта е едноставна: податоците што берзата ги објавува на крајот на секоја трговска сесија да бидат читливи и лесни за споредба — без регистрација и без наплата.',
      'MSE Berza не е поврзана со Македонската берза, Комисијата за хартии од вредност или било кој брокер.',
      'За прашања, предлози или пријавување на грешка во податоците, пишете ни на <a href="mailto:mail@mseberza.info">mail@mseberza.info</a>.',
    ],
  },
  '/izvor-na-podatoci': {
    title: 'Извор на податоци | MSE Berza',
    h1: 'Извор на податоци',
    description: 'Како MSE Berza ги собира податоците: јавните страници на mse.mk, еднаш дневно по затворање на сесијата.',
    body: [
      'Сите податоци се преземаат од јавно достапните страници на Македонската берза (mse.mk): листа на симболи, страници на издавачи, историски податоци и индексни вредности.',
      'Македонската берза објавува податоци еднаш дневно, по затворање на трговската сесија (работни денови, трговска сесија 09:00–14:00). Затоа и MSE Berza се ажурира со истото темпо — ова не е берзански feed во реално време.',
      'Податоците се прикажуваат какви што се објавени, без корекции. За официјални и правно обврзувачки податоци, секогаш користете mse.mk.',
    ],
  },
  '/metodologija': {
    title: 'Методологија | MSE Berza',
    h1: 'Методологија',
    description: 'Како се пресметуваат ликвидните компании, дивидендниот принос и показателите прикажани на MSE Berza.',
    body: [
      '<strong>Ликвидни компании:</strong> компанија е означена како ликвидна ако тргувала најмалку 5 пати во последните 90 дена и има просечен дневен промет од најмалку 300.000 денари. Ова ги отстранува хартиите што технички се котираат, но практично не се тргуваат.',
      '<strong>Дивиденди:</strong> дивидендата по акција и дивидендниот принос се преземаат од табелите со финансиски показатели објавени од издавачот. Исплатата (payout) се пресметува како однос на дивиденда по акција и заработка по акција.',
      '<strong>Графици:</strong> линијата е обоена по дневен правец — зелено кога цената затворила над претходното затворање, црвено кога под него. Сивите столпчиња претставуваат волумен.',
      '<strong>Ограничувања:</strong> ова се едноставни, јавно достапни показатели. Не е финансиски совет, не е препорака за купување или продавање и не е замена за анализа на лиценциран брокер.',
    ],
  },
};

function renderTrustPage(pathname) {
  const p = TRUST_PAGES[pathname];
  if (!p) return null;
  return pageShell({
    title: p.title,
    description: p.description,
    canonical: `${SITE_URL}${pathname}`,
    h1: p.h1,
    // Promote a leading run-in label ("<strong>Label:</strong> …") into a real
    // <h3> so long trust pages get a scannable outline instead of a wall of
    // paragraphs (Chunking / Proximity).
    bodyHtml: p.body.map((t) => {
      const m = /^<strong>(.+?):<\/strong>\s*([\s\S]*)$/.exec(t);
      return m ? `<h3>${m[1]}</h3>\n<p>${m[2]}</p>` : `<p>${t}</p>`;
    }).join('\n'),
  });
}

// /sitemap — user-friendly HTML sitemap: every canonical, indexable URL,
// grouped (market pages, site info, companies A–Z). Mirrors sitemap.xml;
// embed/API pages and #anchors are intentionally excluded (not canonical).
async function renderSitemapPage() {
  const quotes = Object.values(await store.getQuotes());
  const prim = quotes
    .filter((q) => q.primary !== false)
    .sort((a, b) => String(a.symbol).localeCompare(String(b.symbol)));
  const li = (href, label) => `<li><a href="${href}">${label}</a></li>`;
  const market = [
    li('/', 'Почетна — котации во живо'),
    li('/widgets.html', 'Виџети за твојот сајт'),
    li('/kursna-lista', 'Курсна листа на НБРМ'),
  ].join('\n');
  const info = [
    li('/za-nas', 'За нас'),
    li('/izvor-na-podatoci', 'Извор на податоци'),
    li('/metodologija', 'Методологија'),
    li('/prasanja', 'Прашања и одговори'),
    li('/sitemap', 'Мапа на сајтот'),
  ].join('\n');
  // Companies grouped by ticker first letter (a leading digit → '0–9').
  const groups = new Map();
  for (const q of prim) {
    const ch = String(q.symbol || '').charAt(0).toUpperCase();
    const key = /[0-9]/.test(ch) ? '0–9' : ch;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(q);
  }
  const letters = [...groups.keys()]
    .sort((a, b) => (a === '0–9' ? -1 : b === '0–9' ? 1 : a.localeCompare(b)));
  const gid = (L) => (L === '0–9' ? '09' : L);
  const nav = `<nav class="faq-toc" aria-label="Азбучен индекс">${letters.map((L) => `<a href="#grp-${gid(L)}">${esc(L)}</a>`).join('')}</nav>`;
  const sections = letters.map((L) => {
    const items = groups.get(L)
      .map((q) => li(`/s/${encodeURIComponent(q.symbol)}`, `${esc(q.symbol)} — ${esc(q.name || '')}`))
      .join('\n');
    return `<section id="grp-${gid(L)}"><h3 class="sitemap-letter">${esc(L)}</h3><ul class="sitemap-cols">${items}</ul></section>`;
  }).join('\n');
  const bodyHtml = `<p>Преглед на сите страници на MSE Berza: пазарни податоци, информации за сајтот и страници на компаниите по азбучен ред.</p>
<h2>Пазар</h2>
<ul class="sitemap-list">${market}</ul>
<h2>За сајтот</h2>
<ul class="sitemap-list">${info}</ul>
<h2>Компании по азбучен ред</h2>
${nav}
${sections}
<style>
.sitemap-list, .sitemap-cols { list-style: none; margin: 0 0 6px; padding: 0; }
.sitemap-list { display: grid; gap: 0 24px; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); }
.sitemap-list li, .sitemap-cols li { line-height: 2; }
.sitemap-letter { font-size: 15px; margin: 14px 0 2px; color: var(--md-sys-color-primary); }
.sitemap-cols { columns: 3; column-gap: 24px; }
.sitemap-cols li { break-inside: avoid; }
/* Keep jumped-to letter sections clear of the sticky topbar. */
[id^="grp-"] { scroll-margin-top: 76px; }
@media (max-width: 599px) { .sitemap-cols { columns: 2; } }
@media (max-width: 399px) { .sitemap-cols { columns: 1; } }
</style>`;
  return pageShell({
    title: 'Мапа на сајтот | MSE Berza',
    description: 'Мапа на сајтот на MSE Berza: котации, курсна листа, виџети, информации и страници на сите компании на Македонската берза.',
    canonical: `${SITE_URL}/sitemap`,
    h1: 'Мапа на сајтот',
    bodyHtml,
  });
}

// ---- Boot readiness --------------------------------------------------------
// store.init() (schema migration + symbol list) must finish before any DB-backed
// response is served. On a serverless cold start the first request can arrive
// within milliseconds of boot; without this gate it hits a missing schema,
// throws, and the catch-all hands back an empty-but-200 payload.
// Memoised: after the first successful init every await is a no-op.
let readyPromise = null;
function ensureReady() {
  if (!readyPromise) {
    readyPromise = store.init()
      .then(async (syms) => {
        log.info(`store ready: ${Array.isArray(syms) ? syms.length : 0} symbols`);
        // startScheduler is synchronous (it kicks off its own async IIFE), so a
        // throw here must not be mistaken for an init failure.
        try {
          store.startScheduler();
        } catch (e) {
          log.error(`scheduler start error: ${e.message}`);
        }
        // Serverless functions freeze once the response is sent, so the
        // scheduler's background timers can't be relied on for the daily push.
        // Run the (guarded, deduped) movers refresh + notify inside this real
        // request instead — normally a no-op, bounded so it can't stall boot.
        try {
          await Promise.race([
            store.moversTick(),
            new Promise((r) => setTimeout(r, 7000)),
          ]);
        } catch (e) {
          log.warn(`movers tick at boot: ${e.message}`);
        }
        return true;
      })
      .catch((e) => {
        log.error(`store init error: ${e.message}`);
        readyPromise = null; // let the next request retry
        throw e;
      });
  }
  return readyPromise;
}

// Await readiness without blocking forever; replies 503 (uncacheable) on
// failure so the client retries instead of caching an empty page.
async function waitReady(res) {
  try {
    await withTimeoutMs(ensureReady(), 20000, 'store init');
    return true;
  } catch (e) {
    log.error(`not ready: ${e.message}`);
    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': '5' });
    res.end(JSON.stringify({ error: 'initializing', detail: e.message }));
    return false;
  }
}

function withTimeoutMs(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)),
  ]);
}

// Static assets and DB-free endpoints answer instantly on a cold start; every
// other route reads Postgres and therefore waits for the init gate.
const STATIC_ASSET_RE = /\.(html|css|js|mjs|map|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|eot|json|webmanifest|txt)$/i;
// /sitemap.xml is intentionally NOT gated on store.init: it only needs a plain
// quotes read, and it must answer crawlers even during a cold start or a DB
// hiccup (a 5xx here is what shows up as "Couldn't fetch" in Search Console).
const DB_FREE_PATHS = new Set(['/api/version', '/api/market', '/api/logs', '/api/push/key', '/robots.txt', '/sitemap.xml', '/health', '/healthz']);
function needsDb(pathname) {
  if (DB_FREE_PATHS.has(pathname)) return false;
  return !STATIC_ASSET_RE.test(pathname);
}

// Sitemap XML builder + cache. On a DB failure we serve the last good sitemap
// (or the static pages) with a 200 — a crawler must never see an error here.
function buildSitemapXml(symbols) {
  const urls = ['/', '/widgets.html', '/makro', '/prasanja', '/kursna-lista', '/za-nas', '/izvor-na-podatoci', '/metodologija', '/sitemap']
    .concat(symbols.map((s) => `/s/${s}`));
  return '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
    + urls.map((u) => `  <url><loc>${SITE_URL}${u}</loc></url>`).join('\n')
    + '\n</urlset>';
}
const STATIC_SITEMAP_XML = buildSitemapXml([]);
let sitemapCache = null; // last successfully built full sitemap

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  // Health check — respond immediately for platform probes
  if (url.pathname === '/health' || url.pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, ready: !!store.lastPoll }));
  }
  if (needsDb(url.pathname) && !(await waitReady(res))) return;
  if (url.pathname.startsWith('/api/')) {
    try {
      return await handleApi(req, res, url);
    } catch (e) {
      log.error(`api handler: ${e.message}`);
      return sendJson(res, { error: e.message }, 500);
    }
  }

  // ---- SEO / SSR routes ----
  if (url.pathname === '/sitemap.xml') {
    let xml;
    // A degraded sitemap (fallback/static) must not stick at the edge, or a
    // single slow DB read would hide the symbol URLs from crawlers for 30 min.
    let cache = 'public, max-age=1800, s-maxage=3600';
    try {
      // Race the DB read against a short timeout: on a cold start the pool can
      // stall past Vercel's function limit, which kills the request before the
      // catch below runs and shows up as "Couldn't fetch" in Search Console.
      const quotes = Object.values(await withTimeoutMs(store.getQuotes(), 4000, 'sitemap quotes'));
      const prim = quotes.filter((q) => q.primary !== false).map((q) => q.symbol).sort();
      xml = buildSitemapXml(prim);
      sitemapCache = { xml, at: Date.now() };
    } catch (e) {
      log.warn(`sitemap build failed (${e.message}), falling back to the symbol list`);
      // A single small meta row instead of 147 JSONB quote payloads: if the
      // quotes read is what timed out, this still yields a full sitemap rather
      // than the near-empty static one that reads as "0 discovered pages".
      try {
        const active = await withTimeoutMs(db.getMeta('active', null), 1500, 'sitemap active');
        if (Array.isArray(active) && active.length) {
          xml = buildSitemapXml(active.slice().sort());
          cache = 'public, max-age=300, s-maxage=300';
        }
      } catch (e2) {
        log.warn(`sitemap symbol-list fallback failed: ${e2.message}`);
      }
      if (!xml) {
        xml = (sitemapCache && sitemapCache.xml) || STATIC_SITEMAP_XML;
        cache = 'public, max-age=300, s-maxage=300';
      }
    }
    res.writeHead(200, {
      'Content-Type': 'application/xml; charset=utf-8',
      // An explicit length instead of chunked: Googlebot is fine with chunked,
      // but a complete, self-describing 200 removes the last thing any
      // intermediary could disagree about.
      'Content-Length': Buffer.byteLength(xml),
      'Cache-Control': cache,
    });
    return res.end(xml);
  }

  // A second, independent URL for the same content. If Google's record for
  // /sitemap.xml is wedged from an old failing build, a fresh path resets it —
  // and a sitemap index is the shape Google re-reads most reliably.
  if (url.pathname === '/sitemap_index.xml') {
    const idx = '<?xml version="1.0" encoding="UTF-8"?>\n'
      + '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
      + '  <sitemap><loc>https://mseberza.info/sitemap.xml</loc></sitemap>\n'
      + '</sitemapindex>\n';
    res.writeHead(200, {
      'Content-Type': 'application/xml; charset=utf-8',
      'Content-Length': Buffer.byteLength(idx),
      'Cache-Control': 'public, max-age=3600, s-maxage=3600',
    });
    return res.end(idx);
  }

  const sm = url.pathname.match(/^\/s\/([A-Za-z0-9]+)$/);
  if (sm) {
    try {
      const html = await renderSymbolPage(sm[1].toUpperCase());
      if (html) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, s-maxage=300' });
        return res.end(html);
      }
    } catch (e) {
      log.error(`/s/${sm[1]}: ${e.message}`);
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('404 — непознат симбол');
  }

  if (url.pathname === '/prasanja') {
    try {
      const html = renderFaqPage();
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, s-maxage=3600' });
      return res.end(html);
    } catch (e) {
      log.error(`/prasanja: ${e.message}`);
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('error');
    }
  }

  if (url.pathname === '/kursna-lista') {
    try {
      const html = await renderFxListPage();
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, s-maxage=3600' });
      return res.end(html);
    } catch (e) {
      log.error(`/kursna-lista: ${e.message}`);
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('error');
    }
  }

  if (url.pathname === '/makro') {
    try {
      const html = await renderMacroPage();
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, s-maxage=1800' });
      return res.end(html);
    } catch (e) {
      log.error('/makro: ' + e.message);
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('error');
    }
  }

  if (url.pathname === '/sitemap') {
    try {
      const html = await renderSitemapPage();
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, s-maxage=3600' });
      return res.end(html);
    } catch (e) {
      log.error(`/sitemap: ${e.message}`);
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('error');
    }
  }

  if (TRUST_PAGES[url.pathname]) {
    const html = renderTrustPage(url.pathname);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, s-maxage=3600' });
    return res.end(html);
  }

  if (url.pathname === '/') {
    return sendHome(req, res);
  }

  // static files
  let filePath = path.join(PUBLIC_DIR, url.pathname === '/' ? 'index.html' : url.pathname);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('forbidden');
  }
  sendFile(res, filePath, req);
});

// Graceful shutdown — close server + DB pool so in-flight writes finish
// before the platform kills the container.
function shutdown(signal) {
  log.info(`${signal} received — draining connections`);
  server.close(() => {
    log.info('HTTP server closed');
    process.exit(0);
  });
  // Force exit after 10s if server won't drain
  setTimeout(() => {
    log.warn('forced exit after drain timeout');
    process.exit(1);
  }, 10000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

async function main() {
  // Mark healthy immediately so platform health probes pass (critical for
  // Cloud Run / suga.app — they kill containers that don't show ready in time).
  store.markReady();
  // Start listening immediately — the init gate inside the request handler
  // holds DB-backed routes until store.init() has finished (see ensureReady).
  server.listen(PORT, '0.0.0.0', () => {
    log.info(`MSE Clone dashboard listening on 0.0.0.0:${PORT}`);
  });
  // Kick off init immediately so the gate is already resolved for the first
  // real request; failures are surfaced per-request as 503, not here.
  ensureReady().catch(() => {});
}

// Global crash handlers — don't let unhandled errors kill the process silently.
process.on('uncaughtException', (e) => log.error(`uncaughtException: ${e.message}`));
process.on('unhandledRejection', (e) => log.error(`unhandledRejection: ${e && e.message}`));

main().catch((e) => {
  log.error(`FATAL: ${e.message}`);
  process.exit(1);
});
