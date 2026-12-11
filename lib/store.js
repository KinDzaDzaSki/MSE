const { fetchSymbolList, fetchHistory, fetchQuote, fetchIndex, fetchIndexHistory, changeFromHistory, week52ChangeFromHistory, isEquity, fetchFinancialData, sortByDate, parseMDY, fetchMovers } = require('./scraper');
const db = require('./db');
const log = require('./logger');
const { maybeRefreshFX } = require('./fx');
const companies = require('./companies');
const faviconsLib = require('./favicons');
const { nowSkopje, skopjeClock, isMarketOpen, isPollingWindow, isFinalCaptureWindow, isTradingDay } = require('./market');
const macroLib = require('./macro');

// Web Push (optional). The feature stays disabled unless web-push is installed
// AND the VAPID env vars are configured.
let webpush = null;
try { webpush = require('web-push'); } catch (e) { webpush = null; }
const VAPID_PUBLIC = process.env.VAPID_PUBLIC_KEY || '';
const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY || '';
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:mail@mseberza.info';
const pushEnabled = !!(webpush && VAPID_PUBLIC && VAPID_PRIVATE);
if (pushEnabled) {
  try { webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC, VAPID_PRIVATE); }
  catch (e) { log.warn(`web-push VAPID config failed: ${e.message}`); }
}

function fmtDate(d) {
  // UTC getters: the Date is Date.UTC-built Skopje wall-clock (see nowSkopje).
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${mm}/${dd}/${d.getUTCFullYear()}`;
}

let state = {
  symbols: [],
  lastPoll: null,
  polling: false,
  // spark series: { asOf, series: { SYM: [closes...] } } — full-resolution 1Y
  // closes, rebuilt at the end of every poll and persisted so clients draw
  // sparklines from /api/sparks without touching the history table.
  sparks: { asOf: null, series: {} },
};

// Called immediately on boot so platform health probes see ready=true.
// Actual poll data fills in later in the background.
function markReady() {
  state.lastPoll = Date.now();
}

async function init() {
  await db.migrate();
  // Prefer the persisted active company list; otherwise fall back to the raw
  // full list (bonds included) which the first poll will narrow down.
  let active = await db.getMeta('active', null);
  let all = await db.getMeta('symbols', null);
  if (Array.isArray(active) && active.length) {
    state.symbols = active;
  } else if (Array.isArray(all) && all.length) {
    state.symbols = all;
  } else {
    log.info('fetching symbol list...');
    state.symbols = await fetchSymbolList();
    await db.setMeta('symbols', state.symbols);
    log.info(`got ${state.symbols.length} symbols`);
  }
  // Sparkline series (full-resolution 1Y closes) are persisted so a cold
  // serverless start can serve them without reading the whole history table.
  try {
    const sparks = await db.getMeta('sparks', null);
    if (sparks && sparks.series && typeof sparks.series === 'object') {
      state.sparks = sparks;
      log.info(`spark series loaded: ${Object.keys(sparks.series).length} symbols`);
    }
  } catch (e) {
    log.warn(`spark series load failed: ${e.message}`);
  }
  return state.symbols;
}

// Downsample is deliberately NOT used: sparklines render the full series.
// Symbol -> closes (1Y, full resolution, chronological) is what /api/sparks
// serves; no dates are sent because the sparkline only needs the shape.
// A series persisted before the 52-week window existed (or written by an older
// build) still holds the lifetime closes: 6,031 points for SBT. The window is
// applied when a poll rebuilds the series, so until the next poll the stored
// blob is the old shape. Clamp on the way out — 364 days is ~260 trading days,
// so 262 is the most a windowed series can hold; anything longer is pre-window.
const SPARK_MAX_POINTS = 262;
function clampSpark(vals) {
  if (!Array.isArray(vals)) return vals;
  return vals.length > SPARK_MAX_POINTS ? vals.slice(-SPARK_MAX_POINTS) : vals;
}
function getSpark(symbol) {
  const s = state.sparks && state.sparks.series;
  return clampSpark(s && s[symbol]) || null;
}
function getSparks() {
  const sp = state.sparks || { asOf: null, series: {} };
  const src = sp.series || {};
  let clamped = false;
  const series = {};
  for (const sym of Object.keys(src)) {
    const before = src[sym];
    const after = clampSpark(before);
    if (after !== before) clamped = true;
    series[sym] = after;
  }
  return clamped ? { ...sp, series } : sp;
}

// Build the full spark series from stored history — pure DB reads, no MSE
// requests. Used on boot when the cached series are missing (fresh deploy, new
// feature), so the dashboard gets instant sparklines even while closed.
async function rebuildSparksFromDb() {
  const syms = getSymbols();
  const series = {};
  const BATCH = 20;
  for (let i = 0; i < syms.length; i += BATCH) {
    const slice = syms.slice(i, i + BATCH);
    await Promise.all(slice.map(async (sym) => {
      try {
        const vals = sparkClosesOf(await db.getHistory(sym));
        if (vals.length > 1) series[sym] = vals;
      } catch (e) { /* skip symbol */ }
    }));
  }
  const n = Object.keys(series).length;
  if (n) {
    state.sparks = { asOf: state.lastPoll || Date.now(), series };
    await db.setMeta('sparks', state.sparks);
    log.info(`spark series rebuilt from DB: ${n} symbols (full resolution)`);
  }
  return n;
}

// Chronological closes from stored history rows, windowed to the last 52 weeks.
// A sparkline is a 64px-wide glyph, so the lifetime series is the wrong shape:
// after the deep backfill /api/sparks carried 6,031 points for SBT (25 years)
// and drew them all into that column, which read as a smudge and described a
// decade the quote has nothing to do with. The window is anchored on the
// newest row, not on `Date.now()`, so a weekend or a stale feed does not empty
// the series. Symbols with less than a year of trades keep everything they have.
const SPARK_WINDOW_MS = 364 * 24 * 60 * 60 * 1000;
function sparkClosesOf(rows) {
  const sorted = (rows || [])
    .filter((r) => r.last != null)
    .slice()
    .sort((a, b) => (parseMDY(a.date) ?? 0) - (parseMDY(b.date) ?? 0));
  const vals = sorted.map((r) => +Number(r.last).toFixed(2));
  if (vals.length < 2) return vals;
  const newest = parseMDY(sorted[sorted.length - 1].date);
  if (!newest) return vals.slice(-252);
  const from = newest - SPARK_WINDOW_MS;
  let i = 0;
  while (i < sorted.length && (parseMDY(sorted[i].date) ?? 0) < from) i++;
  const kept = vals.slice(i);
  return kept.length > 1 ? kept : vals.slice(-2);
}

function getSymbols() {
  return state.symbols;
}

// ---- Liquidity (data-driven, recalculated every poll) ----
// A symbol is "liquid" when it is an equity AND traded regularly
// (>= LIQUID_DAYS90 sessions with volume in the last 90 days) AND with
// meaningful size (avg turnover over its last 20 active sessions
// >= LIQUID_MIN_TURNOVER MKD). Block-trade ghosts (huge 1y turnover, few
// sessions) fail the regularity test.
const LIQUID_DAYS90 = 5;
const LIQUID_MIN_TURNOVER = 300000;

function computeLiquidity(hist) {
  const cutoff = nowSkopje().getTime() - 90 * 24 * 60 * 60 * 1000;
  const active = [];
  let activeDays90 = 0;
  for (const r of hist || []) {
    if (!(r.volume > 0)) continue;
    const t = parseMDY(r.date);
    if (t == null) continue;
    active.push({ t, to: r.turnoverTotal || r.turnoverBest || 0 });
    if (t >= cutoff) activeDays90++;
  }
  active.sort((a, b) => a.t - b.t);
  const last20 = active.slice(-20);
  const avg20 = last20.length ? last20.reduce((s, r) => s + r.to, 0) / last20.length : 0;
  return { activeDays90, avg20, lifetimeActive: active.length };
}

// ---- Newest-gap repair (poll-driven) -------------------------------------
// Which session each series should end on, known without another DB read: the
// poll already holds the last 20 sessions of every symbol in `metrics`.
const CATCHUP_LIMIT = 80;        // symbols attempted per poll (MSE answers in ~0.1s)
const CATCHUP_CONCURRENCY = 8;
const CATCHUP_BUDGET_MS = 6000;  // hard stop, so a poll never stalls on it
let catchupDay = null;
const catchupChecked = new Set();

async function repairTail(symbol, fromMs) {
  const rows = (await fetchHistory(symbol, fmtDate(new Date(fromMs)), fmtDate(nowSkopje()))) || [];
  const usable = rows.filter((r) => r && r.date);
  if (usable.length) await db.upsertHistoryRows(symbol, usable);
  return usable.length;
}

async function catchupStep(metrics) {
  const repaired = new Set();
  const day = skopjeDayKey();
  if (catchupDay !== day) { catchupDay = day; catchupChecked.clear(); }
  const todayMs = mseDateMs(fmtDate(nowSkopje()));
  if (todayMs == null) return repaired;
  const behind = [];
  for (const sym of getSymbols()) {
    if (catchupChecked.has(sym)) continue;
    const hist = (metrics[sym] && metrics[sym].hist) || [];
    const newest = hist.length ? mseDateMs(hist[hist.length - 1].date) : null;
    if (newest != null && newest >= todayMs) { catchupChecked.add(sym); continue; }
    behind.push([sym, newest]);
  }
  if (!behind.length) return repaired;
  // Freshest gap first: a name that traded yesterday is a real hole in its
  // chart, a shell that last traded in 2019 is not — and this ordering keeps
  // the shells from ever crowding out the names people actually look at.
  behind.sort((a, b) => (b[1] || 0) - (a[1] || 0));
  const started = Date.now();
  const batch = behind.slice(0, CATCHUP_LIMIT);
  for (let i = 0; i < batch.length; i += CATCHUP_CONCURRENCY) {
    if (Date.now() - started > CATCHUP_BUDGET_MS) break;
    await Promise.all(batch.slice(i, i + CATCHUP_CONCURRENCY).map(async ([sym, newest]) => {
      catchupChecked.add(sym); // one attempt per symbol per session, per instance
      try {
        const from = (newest == null ? todayMs - 10 * DAY_MS : newest) + DAY_MS;
        if (from > todayMs) return;
        if (await repairTail(sym, from)) repaired.add(sym);
      } catch (e) {
        log.warn(`newest-gap repair ${sym}: ${e.message}`);
      }
    }));
  }
  return repaired;
}

async function pollQuotes() {
  if (state.polling) return;
  state.polling = true;
  const t0 = Date.now();
  try {
    const syms = state.symbols;
    const prev = await db.getAllQuotes();

    // ---- Pass 1: liquidity metrics for every symbol (DB reads only) ----
    const metrics = {};
    const MBATCH = 20;
    for (let i = 0; i < syms.length; i += MBATCH) {
      const batch = syms.slice(i, i + MBATCH);
      await Promise.all(batch.map(async (sym) => {
        try {
          const { recent, life } = await db.getHistorySplit(sym);
          metrics[sym] = { hist: recent, ...computeLiquidity(recent), lifetimeActive: life };
        } catch (e) {
          // A transient read failure must NOT wipe the symbol's standing
          // (a zeroed metric would drop it from the liquid list and could
          // flip its primary-series choice). Fall back to the metrics stored
          // on the previous quote — they are stamped there on every poll —
          // and mark failed so nothing treats them as freshly computed.
          const p = prev[sym] || {};
          metrics[sym] = (p.m90 != null || p.life != null)
            ? { hist: [], activeDays90: p.m90 || 0, avg20: p.a20 || 0, lifetimeActive: p.life || 0, failed: true }
            : { hist: [], activeDays90: 0, avg20: 0, lifetimeActive: 0, failed: true };
        }
      }));
    }

    // ---- Group by issuer name (from previous quotes), pick primary series ----
    // Primary = most lifetime active trading days; tie -> shorter symbol.
    // Secondary series share the aggregated quote page, so they are never
    // fetched — their quote is derived from the primary below.
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const groups = {}; // normalizedName -> [syms]
    const nameOf = {};
    for (const sym of syms) {
      const nm = norm((prev[sym] && prev[sym].name) || sym);
      nameOf[sym] = (prev[sym] && prev[sym].name) || sym;
      (groups[nm] = groups[nm] || []).push(sym);
    }
    const primaryOf = {};
    for (const nm of Object.keys(groups)) {
      const members = groups[nm].slice().sort((a, b) => {
        const d = (metrics[b].lifetimeActive || 0) - (metrics[a].lifetimeActive || 0);
        return d !== 0 ? d : a.length - b.length;
      });
      for (const m of members) primaryOf[m] = members[0];
    }
    const primaries = [...new Set(Object.values(primaryOf))];

    // ---- Pass 2: fetch quotes for primaries only ----
    const results = {};
    const activeSet = [];
    let ok = 0;
    const BATCH = 10;
    for (let i = 0; i < primaries.length; i += BATCH) {
      const batch = primaries.slice(i, i + BATCH);
      const settled = await Promise.allSettled(batch.map(async (sym) => {
        let q = null;
        for (let attempt = 0; attempt < 3 && !q; attempt++) {
          try {
            q = await fetchQuote(sym);
          } catch (e) {
            if (attempt < 2) await new Promise((r) => setTimeout(r, 400));
          }
        }
        if (!q) return null;
        const { hist } = metrics[sym];
        const chg = changeFromHistory(hist);
        const chg52 = week52ChangeFromHistory(hist);
        const valid = hist.filter((r) => r.last != null);
        const dailyChange = valid.length >= 2
          ? +(valid[valid.length - 1].last - valid[valid.length - 2].last).toFixed(2)
          : null;
        const hasTraded = hist.some((r) => r.volume && r.volume > 0);
        const isActive = isEquity(q.segment, q.name, sym) || hasTraded;
        const equity = isEquity(q.segment, q.name, sym);
        const m = metrics[sym];
        const liq = equity && m.activeDays90 >= LIQUID_DAYS90 && m.avg20 >= LIQUID_MIN_TURNOVER;
        // Stamp the liquidity metrics on the quote so a future transient DB
        // failure can carry them forward (see the Pass-1 catch above).
        // MSE stops publishing a price for issuers that go dormant (the page
        // keeps the name and segment but no last price). Blanking the card and
        // — worse — letting the no-price cleanup delete the symbol loses a
        // real listing, so the last known close is carried forward.
        const prevQ = prev[sym] || {};
        const lastPrice = q.lastPrice != null ? q.lastPrice : (prevQ.lastPrice != null ? prevQ.lastPrice : null);
        const quote = { ...q, lastPrice, changePct: chg, dailyChange, week52Chg: chg52, ts: Date.now(), liq, primary: true, m90: m.activeDays90, a20: Math.round(m.avg20), life: m.lifetimeActive };
        const seriesList = Object.keys(primaryOf).filter((s) => primaryOf[s] === sym && s !== sym);
        if (seriesList.length) quote.seriesList = seriesList;
        return { sym, quote, isActive };
      }));
      for (const r of settled) {
        if (r.status === 'fulfilled' && r.value) {
          results[r.value.sym] = r.value.quote;
          ok++;
          if (r.value.isActive) activeSet.push(r.value.sym);
        }
      }
      await new Promise((r) => setTimeout(r, 40)); // be polite between batches
    }

    // ---- Pass 3: secondary series derive from their primary ----
    let secCount = 0;
    for (const sym of syms) {
      const pSym = primaryOf[sym];
      if (pSym === sym) continue;
      const src = results[pSym];
      if (!src) continue; // primary failed this poll — secondary drops too
      const { hist } = metrics[sym];
      const chg = changeFromHistory(hist);
      const chg52 = week52ChangeFromHistory(hist);
      const valid = hist.filter((r) => r.last != null);
      const dailyChange = valid.length >= 2
        ? +(valid[valid.length - 1].last - valid[valid.length - 2].last).toFixed(2)
        : null;
      const hasTraded = hist.some((r) => r.volume && r.volume > 0);
      results[sym] = { ...src, symbol: sym, changePct: chg, dailyChange, week52Chg: chg52, ts: Date.now(), liq: false, primary: false, seriesOf: pSym };
      delete results[sym].seriesList;
      secCount++;
      if (isEquity(src.segment, nameOf[sym], sym) || hasTraded) activeSet.push(sym);
    }

    if (Object.keys(results).length) {
      // Carry the company website (favicon logo) onto every quote so both the
      // client and the SSR pages get it from the single /api/quotes payload.
      // `fav` = "has an official site" -> the client runs the icon chain
      // (self-hosted favicon if we crawled one, else Google in-browser, else
      // monogram). Symbols without a site render the monogram immediately.
      // `favv` = the favicon's fetched_at — used as a cache-busting version in
      // the /api/favicon URL, so a re-crawl propagates immediately instead of
      // waiting out the browser's 24h favicon cache.
      const [companies, favicons] = await Promise.all([db.getAllCompanies(), db.getFaviconVersions()]);
      for (const [sym, q] of Object.entries(results)) {
        const site = companies[sym] && companies[sym].website;
        if (site) q.site = site;
        q.fav = !!site;
        q.favv = favicons[sym] ? favicons[sym].fetchedAt || 0 : 0;
      }
      // Change detection: MSE quotes are end-of-day, so most polls produce
      // zero real changes. `ts` always differs, so compare payloads without
      // it and persist only what actually moved. This collapses ~154 upserts
      // per minute into a handful per day outside the publication moment.
      const sig = (q) => { const c = { ...q }; delete c.ts; return JSON.stringify(c); };
      const changed = {};
      for (const [sym, q] of Object.entries(results)) {
        if (!prev[sym] || sig(prev[sym]) !== sig(q)) changed[sym] = q;
      }
      if (Object.keys(changed).length) {
        await db.upsertQuotes(changed);
      }
      // ---- Session the cron never reached --------------------------------
      // A hole left behind by the daily backfill cron (12/10 and 12/11 were
      // exactly that) stays missing unless something re-reads the source. The
      // poll is the only code that runs whenever anyone looks at the site, so it
      // closes the gap itself: a few symbols per poll, one request each (MSE
      // answers in ~0.1s), freshest gaps first. Runs BEFORE the day-write below
      // and on the history as loaded — otherwise today's synthetic row would
      // hide the hole and the symbol would look current.
      let repairedTail = new Set();
      try {
        repairedTail = await catchupStep(metrics);
        if (repairedTail.size) log.info(`newest-gap repair: ${repairedTail.size} symbol(s)`);
      } catch (e) {
        log.warn(`newest-gap repair: ${e.message}`);
      }
      // Keep every chart's last point on the same session as its price.
      //
      // Indices already do this in pollIndices (today's row is appended from the
      // index value), but symbol history was only ever written by the daily
      // backfill cron. That cron walks all ~147 symbols inside a 9s budget with
      // one Neon round trip per symbol, so a full pass needs two or three
      // invocations; whenever the cron missed, quotes moved to today while every
      // card's sparkline, % change, daily change and 52-week range stayed pinned
      // to the last session the cron had reached.
      //
      // The quote we just scraped carries the same session fields MSE publishes
      // as a history row, so write it here with the same discipline as the
      // quotes table: only symbols whose quote actually moved, and only when the
      // session produced a volume — a dormant issuer must never get a fabricated
      // flat row for a day it did not trade. The daily cron still overwrites
      // these with the authoritative scraped row (ON CONFLICT DO UPDATE), so
      // this is the same-day path, not a replacement for the reconciliation.
      if (isTradingDay()) {
        const day = fmtDate(nowSkopje()); // M/D/YYYY, MSE's own row format
        const fresh = [];
        for (const [sym, q] of Object.entries(changed)) {
          if (!q.primary || q.lastPrice == null || !(q.volume > 0)) continue;
          if (repairedTail.has(sym)) continue; // already written from the source, verbatim
          fresh.push([sym, {
            date: day,
            last: q.lastPrice,
            max: q.maxPrice,
            min: q.minPrice,
            avg: q.avgPrice,
            chg: q.changePct,
            volume: q.volume,
            turnoverBest: null,
            turnoverTotal: q.value,
          }]);
        }
        for (let i = 0; i < fresh.length; i += 10) {
          await Promise.all(fresh.slice(i, i + 10).map(async ([sym, row]) => {
            try {
              await db.upsertHistoryRows(sym, [row]);
              // The spark build below reads metrics[sym].hist, which was loaded
              // before this write — patch it so the sparkline carries today's
              // close on THIS poll instead of one poll later.
              const hist = metrics[sym] && metrics[sym].hist;
              if (Array.isArray(hist) && hist.length && hist[hist.length - 1].date === row.date) hist[hist.length - 1] = row;
              else if (Array.isArray(hist)) hist.push(row);
            } catch (e) {
              log.warn(`history day-write ${sym}: ${e.message}`);
            }
          }));
        }
        if (fresh.length) log.info(`history day-write: ${fresh.length} symbols for ${day}`);
      }
    }
    const listChanged = JSON.stringify(activeSet) !== JSON.stringify(state.symbols);
    state.symbols = activeSet;
    if (listChanged) {
      await db.setMeta('active', activeSet);
      await db.setMeta('symbols', activeSet);
    }
    state.lastPoll = Date.now();
    // Sparkline series: the 1Y history is already loaded in `metrics`, so build
    // the FULL-resolution closes here (one pass per poll) instead of making
    // every client fetch history. Persisted so cold starts serve it instantly.
    // The series only changes when history changes (EOD), so persist only on
    // an actual change — not on every poll.
    try {
      const series = {};
      for (const sym of Object.keys(results)) {
        const vals = sparkClosesOf((metrics[sym] && metrics[sym].hist) || []);
        if (vals.length > 1) series[sym] = vals;
      }
      const seriesChanged = JSON.stringify(series) !== JSON.stringify(state.sparks.series);
      state.sparks = { asOf: state.lastPoll, series };
      if (seriesChanged) await db.setMeta('sparks', state.sparks);
    } catch (e) {
      log.warn(`spark build failed: ${e.message}`);
    }
    const liquidCount = Object.values(results).filter((q) => q.liq).length;
    log.info(`poll ${ok}/${primaries.length} primaries (+${secCount} series) in ${Date.now() - t0}ms; ${activeSet.length} active, ${liquidCount} liquid; sparks ${Object.keys(state.sparks.series).length}`);
  } finally {
    state.polling = false;
  }
}

// Historical backfill for a symbol: fetch up to ~1yr windows and append.
async function backfillHistory(symbol, days = 365) {
  const existing = await getHistory(symbol);
  const haveDates = new Set(existing.map((r) => r.date));
  const end = nowSkopje();
  let from = new Date(end);
  from.setDate(from.getDate() - days);
  const windows = [];
  let curFrom = new Date(from);
  while (curFrom <= end) {
    const to = new Date(curFrom);
    to.setDate(to.getDate() + 330);
    const realTo = to > end ? end : to;
    windows.push([new Date(curFrom), realTo]);
    curFrom = new Date(to);
    curFrom.setDate(curFrom.getDate() + 1);
  }
  const all = [...existing];
  const fresh = [];
  for (const [f, t] of windows) {
    try {
      const rows = await fetchHistory(symbol, fmtDate(f), fmtDate(t));
      for (const r of rows) {
        if (!haveDates.has(r.date)) {
          all.push(r);
          fresh.push(r);
          haveDates.add(r.date);
        }
      }
    } catch (e) {
      log.error(`backfill ${symbol} window error: ${e.message}`);
    }
  }
  const sorted = sortByDate(all);
  all.length = 0;
  all.push(...sorted);
  if (fresh.length) await db.upsertHistoryRows(symbol, fresh);
  log.info(`backfill ${symbol}: ${all.length} rows (${fresh.length} new)`);
  return all;
}


// ---- Deep history: back to MSE's floor ----------------------------------
// MSE's symbol-history page serves far more than a year — 2010, 2005 and 2001
// windows all return rows for GRNT — so the 1Y ceiling was our own backfill
// window, not the source's. That left the chart's "Сите" (ALL) with nothing
// beyond 1Y. This walks every symbol backwards from its earliest stored row to
// DEEP_FROM in 330-day windows (the chunk size the source tolerates), a few
// symbols at a time, and records how far each one got in meta: a request that
// hits the platform's timeout resumes where it stopped, and a symbol that
// reaches the floor is skipped on later runs.
const DEEP_FROM = Date.UTC(2001, 0, 1);
const DEEP_PROGRESS = 'deep_history_progress';
const DAY_MS = 24 * 60 * 60 * 1000;

// MSE dates are M/D/YYYY without zero padding ("9/4/2026"), so Date.parse
// reads them as an invalid or wrongly-ordered string.
function mseDateMs(s) {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(s || '').trim());
  return m ? Date.UTC(+m[3], +m[1] - 1, +m[2]) : null;
}

async function fetchHistoryWindow(symbol, fromMs, toMs) {
  const existing = await getHistory(symbol);
  const have = new Set(existing.map((r) => r.date));
  const rows = await fetchHistory(symbol, fmtDate(new Date(fromMs)), fmtDate(new Date(toMs)));
  const fresh = rows.filter((r) => r.date && !have.has(r.date));
  if (fresh.length) await db.upsertHistoryRows(symbol, fresh);
  return fresh.length;
}

async function deepBackfillStep({ budgetMs = 20000, concurrency = 4, windowDays = 330 } = {}) {
  const started = Date.now();
  const progress = (await db.getMeta(DEEP_PROGRESS, null)) || {};
  const pending = [];
  for (const sym of getSymbols()) {
    let earliest = typeof progress[sym] === 'number' ? progress[sym] : null;
    if (earliest == null) {
      const rows = await getHistory(sym);
      earliest = (rows.length && mseDateMs(rows[0].date)) || Date.now();
    }
    if (earliest > DEEP_FROM) pending.push([sym, earliest]);
  }
  if (!pending.length) {
    return { done: true, remaining: 0, windows: 0, added: 0, symbols: getSymbols().length };
  }
  let added = 0, windows = 0, cursor = 0;
  const worker = async () => {
    while (cursor < pending.length && Date.now() - started < budgetMs) {
      const [sym, earliest] = pending[cursor++];
      const toMs = earliest - DAY_MS;
      const fromMs = Math.max(DEEP_FROM, toMs - windowDays * DAY_MS);
      let ok = false;
      try {
        added += await fetchHistoryWindow(sym, fromMs, toMs);
        windows += 1;
        ok = true;
      } catch (e) {
        // Do not advance on a failed window: a transient MSE error would
        // otherwise punch a hole in that symbol's history for good. The symbol
        // is retried on the next run; the others keep moving.
        log.warn(`deep backfill ${sym} ${fmtDate(new Date(fromMs))}-${fmtDate(new Date(toMs))}: ${e.message}`);
      }
      if (ok) {
        progress[sym] = Math.min(earliest, fromMs);
        // Write through per window: a step killed by the platform's timeout
        // still keeps the windows it already fetched.
        await db.setMeta(DEEP_PROGRESS, progress);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  const remaining = pending.length - cursor;
  log.info(`deep backfill step: ${windows} windows, ${added} rows, ${remaining} left, ${Date.now() - started}ms`);
  return { done: remaining <= 0, remaining, windows, added, symbols: getSymbols().length };
}

async function getHistory(symbol) {
  return db.getHistory(symbol);
}

// ---- Daily bars: keep every symbol on the last session ---------------------
// `deepBackfillStep` only walks BACKWARDS from a symbol's earliest stored row,
// so it never fetches the newest sessions; the only other writer was the
// in-process job that starts on boot, which a serverless deploy never runs.
// Result: quotes moved to today while every card drew a chart that stopped
// eight weeks back. This walks the symbol list with a cursor inside a time
// budget, one 60-day window per symbol — enough to close any gap since the last
// run — and resumes where it stopped, so a single weekday cron catches up and
// then keeps up. No full-history read: upsertHistoryRows is ON CONFLICT
// (symbol, date) DO UPDATE, so re-sending a window is free.
const DAILY_PROGRESS = 'daily_backfill_progress';
async function fetchRecentWindow(symbol, days) {
  const end = nowSkopje();
  const from = new Date(end);
  from.setDate(from.getDate() - days);
  const rows = (await fetchHistory(symbol, fmtDate(from), fmtDate(end))) || [];
  const usable = rows.filter((r) => r && r.date);
  if (usable.length) await db.upsertHistoryRows(symbol, usable);
  return usable.length;
}

async function dailyBackfillStep({ budgetMs = 9000, concurrency = 5, days = 60 } = {}) {
  const started = Date.now();
  const syms = getSymbols();
  if (!syms.length) return { done: false, fetched: 0, symbols: 0 };
  const saved = (await db.getMeta(DAILY_PROGRESS, null)) || {};
  let cursor = Number.isInteger(saved.cursor) && saved.cursor >= 0 && saved.cursor < syms.length ? saved.cursor : 0;
  let fetched = 0, rows = 0;
  const failed = [];
  const worker = async () => {
    while (Date.now() - started < budgetMs) {
      const i = cursor++;
      if (i >= syms.length) return;
      const sym = syms[i];
      try {
        rows += await fetchRecentWindow(sym, days);
        fetched += 1;
      } catch (e) {
        // Advance anyway: one symbol that keeps failing must not block the queue.
        // It is re-tried once at the end of this pass (see below) so a transient
        // error doesn't cost the symbol a whole cycle.
        log.warn(`daily backfill ${sym}: ${e.message}`);
        failed.push(sym);
      }
      if ((fetched & 7) === 0) await db.setMeta(DAILY_PROGRESS, { cursor: Math.min(cursor, syms.length), updatedAt: Date.now() });
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  // Second chance for the symbols that threw, still inside the time budget.
  let retried = 0;
  for (const sym of failed) {
    if (Date.now() - started >= budgetMs) break;
    try {
      rows += await fetchRecentWindow(sym, days);
      fetched += 1;
      retried += 1;
    } catch (e) { /* stays in failed for the next pass */ }
  }
  if (retried) log.info(`daily backfill: retried ${retried}/${failed.length} failed symbols`);
  const done = cursor >= syms.length;
  if (done) {
    // Indices last: a year page includes the session that just closed.
    for (const code of ['MBI10', 'OMB']) {
      try { await backfillIndexHistory(code); } catch (e) { log.warn(`daily backfill index ${code}: ${e.message}`); }
    }
    await db.setMeta(DAILY_PROGRESS, { cursor: 0, updatedAt: Date.now(), completedAt: Date.now() });
  } else {
    await db.setMeta(DAILY_PROGRESS, { cursor, updatedAt: Date.now() });
  }
  log.info(`daily backfill: ${fetched}/${syms.length} symbols, ${rows} rows, ${done ? 'complete' : 'resumes at ' + cursor}, ${Date.now() - started}ms`);
  return { done, fetched, rows, symbols: syms.length, cursor: done ? 0 : cursor };
}

// ---- Deep index history: back to each index's own first year --------------
// MBI10's year pages return rows from 2004 (2 rows) and are full from 2005;
// OMB starts in 2006. 2001-2003 answer with an empty table, so the floor is
// per index rather than DEEP_FROM — otherwise every run burns four dead
// requests for MBI10 and fifteen for OMB. One year per request, a couple in
// flight, cursor in meta: the first run walks ~20 years for MBI10 and ~20 for
// OMB, later runs only the current year.
const INDEX_FLOOR = { MBI10: 2004, OMB: 2006 };
const DEEP_INDEX_PROGRESS = 'deep_index_progress';
async function deepIndexBackfillStep({ budgetMs = 6000, concurrency = 2 } = {}) {
  const started = Date.now();
  const thisYear = nowSkopje().getUTCFullYear();
  const progress = (await db.getMeta(DEEP_INDEX_PROGRESS, null)) || {};
  // Interleaved by year, newest first: a budget that only covers part of the
  // walk must advance BOTH indices, not finish MBI10 while OMB waits a day.
  const codes = Object.keys(INDEX_FLOOR);
  const nextOf = {};
  let minFloor = Infinity;
  for (const code of codes) {
    nextOf[code] = Number.isInteger(progress[code]) ? Math.min(progress[code], thisYear) : thisYear;
    minFloor = Math.min(minFloor, INDEX_FLOOR[code]);
  }
  const queue = [];
  for (let y = thisYear; y >= minFloor; y--) {
    for (const code of codes) {
      if (y >= INDEX_FLOOR[code] && y <= nextOf[code]) queue.push([code, y]);
    }
  }
  if (!queue.length) return { done: true, remaining: 0, years: 0, rows: 0 };
  let cursor = 0, years = 0, rows = 0;
  const worker = async () => {
    while (cursor < queue.length && Date.now() - started < budgetMs) {
      const [code, year] = queue[cursor];
      try {
        const got = (await fetchIndexHistory(code, year)) || [];
        if (got.length) { await db.upsertHistoryRows(code, got); rows += got.length; }
        years += 1;
        cursor += 1;
        // A 200 with no rows is a year the index did not exist yet — advance.
        progress[code] = Math.min(Number.isInteger(progress[code]) ? progress[code] : year, year - 1);
        await db.setMeta(DEEP_INDEX_PROGRESS, progress);
      } catch (e) {
        // Leave the cursor on this year: a transient error must not skip it.
        log.warn(`deep index ${code} ${year}: ${e.message}`);
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  // Workers take the cursor past the end, so clamp: a negative 'remaining' reads
  // as if there were years to redo.
  const remaining = Math.max(0, queue.length - cursor);
  log.info(`deep index backfill: ${years} years, ${rows} rows, ${remaining} left, ${Date.now() - started}ms`);
  return { done: remaining <= 0, remaining, years, rows };
}

// Backfill historical daily values for an index (e.g. MBI10).
// The recent slice: current and previous year, so a just-closed session lands.
async function backfillIndexHistory(code = 'MBI10') {
  const thisYear = nowSkopje().getUTCFullYear();
  const years = [thisYear - 1, thisYear];
  const all = [];
  for (const year of years) {
    try {
      const rows = await fetchIndexHistory(code, year);
      all.push(...rows);
    } catch (e) {
      log.error(`backfillIndex ${code} year ${year} error: ${e.message}`);
    }
  }
  if (all.length) {
    const existing = await db.getHistory(code);
    const haveDates = new Set(existing.map((r) => r.date));
    const fresh = all.filter((r) => !haveDates.has(r.date));
    if (fresh.length) await db.upsertHistoryRows(code, fresh);
    log.info(`backfillIndex ${code}: ${all.length} rows (${fresh.length} new)`);
  }
  return all;
}

async function pollIndices() {
  // Both published MSE indices: MBI10 (blue chip) + OMB (bond index).
  for (const code of ['MBI10', 'OMB']) {
    try {
      const idx = await fetchIndex(code);
      if (idx.value == null) continue;
      // Non-padded M/D/YYYY — MUST match MSE's scraped date format exactly,
      // otherwise the daily append duplicates the scraped row for the same
      // session (the (symbol, date) key is text).
      const now = nowSkopje();
      const date = `${now.getUTCMonth() + 1}/${now.getUTCDate()}/${now.getUTCFullYear()}`;
      // changePct from the index's own history (last close vs the previous
      // session's close). The MSE page's "% " cell is intermittently empty,
      // so the scraped value is only a fallback.
      let changePct = idx.changePct;
      let rows = [];
      try {
        rows = (await getHistory(code)).filter((r) => r.last != null && r.date !== date);
        const prev = rows.length ? rows[rows.length - 1].last : null;
        if (prev) changePct = +(((idx.value - prev) / prev) * 100).toFixed(2);
      } catch (e) { /* keep scraped fallback */ }
      // Change detection: skip the writes when neither the index value nor
      // today's history row actually moved — outside the publication moment
      // this is the common case, so the poller stops re-writing every 60s.
      const cur = (await db.getAllIndices())[code] || null;
      const idxChanged = !cur || cur.value !== idx.value || cur.changePct !== changePct;
      if (idxChanged) await db.upsertIndex(code, { ...idx, changePct, ts: Date.now() });
      const todayRow = (await getHistory(code)).find((r) => r.date === date);
      if (!todayRow || todayRow.last !== idx.value) {
        await db.upsertHistoryRows(code, [{ date, last: idx.value, max: idx.value, min: idx.value }]);
      }
      if (idxChanged || !todayRow || todayRow.last !== idx.value) {
        log.info(`poll index ${code}=${idx.value} (${changePct != null ? changePct + '%' : '—'})`);
      }
    } catch (e) {
      log.error(`poll index ${code} error: ${e.message}`);
    }
  }
}

// Long scrapes run as background jobs so HTTP requests (which platforms
// cap at ~15s) return immediately. Jobs live in memory; progress is
// polled via getJob(id).
const jobs = new Map();
let jobSeq = 0;
function startBackfillAllJob() {
  const id = `bf${Date.now().toString(36)}${++jobSeq}`;
  const job = { id, status: 'running', done: 0, total: 0, error: null, startedAt: Date.now() };
  jobs.set(id, job);
  (async () => {
    try {
      const syms = getSymbols();
      job.total = syms.length;
      for (const s of syms) {
        await backfillHistory(s, 365);
        job.done++;
      }
      await backfillIndexHistory('MBI10');
      await backfillIndexHistory('OMB');
      job.status = 'done';
      log.info(`backfill-all job ${id} complete (${job.done} symbols)`);
    } catch (e) {
      job.status = 'error';
      job.error = e.message;
      log.error(`backfill-all job ${id} error: ${e.message}`);
    }
  })();
  return job;
}
function getJob(id) {
  return jobs.get(id) || null;
}

// ---- Financials warm-up (dividends view data) ----
// Weekly boot re-run (Q1-r2): the meta timestamp gates the trigger, and the
// 24h TTL inside getFinancials skips anything scraped recently, so re-runs
// are cheap and self-healing.
const FINANCIALS_BACKFILL_INTERVAL = 7 * 24 * 60 * 60 * 1000;

function startFinancialsBackfillJob() {
  const id = `fin${Date.now().toString(36)}${++jobSeq}`;
  const job = { id, status: 'running', done: 0, total: 0, error: null, startedAt: Date.now() };
  jobs.set(id, job);
  (async () => {
    try {
      const syms = getSymbols();
      job.total = syms.length;
      for (const s of syms) {
        try {
          await getFinancials(s);
        } catch (e) {
          log.error(`financials warm ${s} error: ${e.message}`);
        }
        job.done++;
      }
      job.status = 'done';
      log.info(`financials backfill job ${id} complete (${job.done}/${job.total})`);
    } catch (e) {
      job.status = 'error';
      job.error = e.message;
      log.error(`financials backfill job ${id} error: ${e.message}`);
    }
  })();
  return job;
}

// Called once per boot from startScheduler. Returns a job when one started.
async function maybeBackfillFinancials() {
  try {
    const last = await db.getMeta('financials_backfilled_at', 0);
    const ts = typeof last === 'number' ? last : parseInt(last, 10) || 0;
    if (Date.now() - ts < FINANCIALS_BACKFILL_INTERVAL) return null;
    log.info('financials backfill due (weekly) — starting warm-up job');
    await db.setMeta('financials_backfilled_at', Date.now());
    return startFinancialsBackfillJob();
  } catch (e) {
    log.error(`maybeBackfillFinancials error: ${e.message}`);
    return null;
  }
}

// ---- Companies (official website -> favicon logo) ----
// Not run automatically — the data is static. The admin endpoint
// (/api/backfill/companies) can force a re-scrape if ever needed.

// Copy `companies.website` onto already-stored quotes so the logos show up
// immediately after a scrape instead of waiting for the next market-hours poll.
async function attachCompanySites() {
  const [quotes, companies] = await Promise.all([db.getAllQuotes(), db.getAllCompanies()]);
  const patch = {};
  for (const [sym, q] of Object.entries(quotes)) {
    const site = companies[sym] && companies[sym].website;
    if (site && q.site !== site) patch[sym] = { ...q, site };
    else if (!site && q.site) { const { site: _drop, ...rest } = q; patch[sym] = rest; }
  }
  const n = Object.keys(patch).length;
  if (n) await db.upsertQuotes(patch);
  return n;
}

function startCompaniesBackfillJob({ force = false } = {}) {
  const id = `co${Date.now().toString(36)}${++jobSeq}`;
  const job = { id, status: 'running', done: 0, total: 0, error: null, startedAt: Date.now() };
  jobs.set(id, job);
  (async () => {
    try {
      const syms = getSymbols();
      job.total = syms.length;
      const res = await companies.scrapeCompanies(syms, {
        force,
        onProgress: () => { job.done++; },
      });
      job.updated = res.updated;
      job.skipped = res.skipped;
      job.failed = res.failed;
      job.sitesPatched = await attachCompanySites();
      job.status = 'done';
      log.info(`companies backfill job ${id} complete (${res.updated} updated, ${job.sitesPatched} quotes patched)`);
    } catch (e) {
      job.status = 'error';
      job.error = e.message;
      log.error(`companies backfill job ${id} error: ${e.message}`);
    }
  })();
  return job;
}

// ---- Favicons (self-hosted company logos) ----
// Crawls each issuer's official site for its real <link rel=icon> or favicon.ico
// and stores the bytes. No longer run automatically — the data is static; use
// the admin endpoints (/api/backfill/companies, /api/backfill/favicons) to
// force a re-crawl if a company ever rebrands. Each result is persisted as it
// is fetched, so a killed (serverless) job simply resumes on the next attempt.

// Copy the `fav` flag and the favicon version (`favv` = fetched_at) onto stored
// quotes: `fav` = the issuer has an official website (so the client attempts
// the icon chain), `favv` cache-busts the /api/favicon URL. Keeps quotes
// consistent even if they were written before these fields existed.
async function patchQuoteFavs() {
  const [quotes, favs, companies] = await Promise.all([db.getAllQuotes(), db.getFaviconVersions(), db.getAllCompanies()]);
  const patch = {};
  for (const [sym, q] of Object.entries(quotes)) {
    const has = !!(companies[sym] && companies[sym].website);
    const favv = favs[sym] ? favs[sym].fetchedAt || 0 : 0;
    if (!!q.fav !== has || (q.favv || 0) !== favv) patch[sym] = { ...q, fav: has, favv };
  }
  const n = Object.keys(patch).length;
  if (n) await db.upsertQuotes(patch);
  return n;
}

async function startFaviconBackfillJob({ force = false } = {}) {
  const id = `fv${Date.now().toString(36)}${++jobSeq}`;
  const job = { id, status: 'running', done: 0, total: 0, error: null, startedAt: Date.now() };
  jobs.set(id, job);
  (async () => {
    try {
      const syms = getSymbols();
      job.total = syms.length;
      const res = await faviconsLib.scrapeFavicons(syms, { onProgress: () => { job.done++; } });
      job.ok = res.ok; job.none = res.none; job.failed = res.failed;
      job.quotesPatched = await patchQuoteFavs();
      job.status = 'done';
      log.info(`favicon backfill job ${id} complete (${res.ok} ok, ${res.none} none, ${res.failed} failed)`);
    } catch (e) {
      job.status = 'error';
      job.error = e.message;
      log.error(`favicon backfill job ${id} error: ${e.message}`);
    }
  })();
  return job;
}

// Dividend rows from cached financialRatios — zero extra scraping.
// Payers only (Q6); latest-yield desc; consistent = DPS in all year columns.
async function computeDividends() {
  const [quotes, fins] = [await db.getAllQuotes(), await db.getAllFinancials()];
  const out = [];
  for (const [sym, fin] of Object.entries(fins)) {
    const q = quotes[sym];
    if (q && q.primary === false) continue; // secondary series mirror the primary
    const fr = fin && fin.data && fin.data.financialRatios;
    if (!fr || !fr.rows || !fr.years) continue;
    const years = fr.years;
    const parse = (v) => {
      if (v == null) return null;
      const n = parseFloat(String(v).replace(/,/g, '').replace('%', '').trim());
      return isNaN(n) ? null : n;
    };
    const row = (re) => fr.rows.find((r) => re.test(r[0] || ''));
    const dpsRow = row(/dividend per share/i);
    if (!dpsRow) continue;
    const dps = years.map((_, i) => parse(dpsRow[i + 1]));
    if (!dps.some((v) => v != null && v > 0)) continue; // payers only
    const yldRow = row(/dividend yield/i);
    const epsRow = row(/earnings per share/i);
    const yld = yldRow ? years.map((_, i) => parse(yldRow[i + 1])) : years.map(() => null);
    const eps = epsRow ? years.map((_, i) => parse(epsRow[i + 1])) : years.map(() => null);
    const payout = dps.map((d, i) => (d != null && eps[i] != null && eps[i] > 0) ? +((d / eps[i]) * 100).toFixed(1) : null);
    out.push({
      symbol: sym,
      name: q ? q.name : sym,
      lastPrice: q ? q.lastPrice : null,
      liq: q ? !!q.liq : false,
      // logo fields — same as the quotes table so the dividends rows render
      // the company favicon instead of a monogram (favv cache-busts the img URL)
      site: q ? q.site : undefined,
      fav: q ? !!q.fav : false,
      favv: q ? q.favv || 0 : 0,
      years,
      dps,
      yield: yld,
      payout,
      consistent: dps.every((v) => v != null && v > 0),
    });
  }
  out.sort((a, b) => {
    const ya = a.yield[0] == null ? -1 : a.yield[0];
    const yb = b.yield[0] == null ? -1 : b.yield[0];
    return yb - ya;
  });
  return out;
}

async function getQuotes() {
  return db.getAllQuotes();
}
// symbol -> { name, website, source } (empty object before the first scrape).
async function getCompanies() {
  return db.getAllCompanies();
}
async function getIndices() {
  return db.getAllIndices();
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
    ),
  ]);
}

// Poll cadence: MSE is a thin market — trades land minutes-to-hours apart and
// the only guaranteed daily update is the end-of-day publication after the
// 14:00 close. 5 minutes is plenty for live feel at 1/12th the request load
// of the old 60s tick; the EOD capture poll below guarantees the close is
// always caught regardless of tick alignment. Override with POLL_INTERVAL_MS.
const DEFAULT_POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS) || 5 * 60 * 1000;

// EOD capture bookkeeping: exactly one post-close poll per trading day.
let eodCapturedDay = null;
function skopjeDayKey() {
  const d = nowSkopje();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}
function eodCaptureDue() {
  return isFinalCaptureWindow() && eodCapturedDay !== skopjeDayKey();
}
function markEodCaptured() {
  eodCapturedDay = skopjeDayKey();
}

// Boot-time EOD safety net: on a quiet day every serverless instance can go
// cold before the exchange publishes the final numbers, so no warm scheduler
// ever runs the capture poll. If a cold start happens after the capture
// window on a trading day and the newest quote predates the close, this
// signals the boot policy to poll once anyway. (Quote `ts` is stamped on
// every poll for all symbols, so it is the poll time, not the trade time.)
async function missedEodCapture() {
  const d = nowSkopje();
  if (!isTradingDay(d)) return false;
  const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
  if (mins <= 16 * 60) return false; // capture window not over yet
  const quotes = await db.getAllQuotes();
  let newest = 0;
  for (const q of Object.values(quotes)) if ((q.ts || 0) > newest) newest = q.ts;
  if (!newest) return false;
  const s = skopjeClock(new Date(newest));
  const sameDay = s.getUTCFullYear() === d.getUTCFullYear()
    && s.getUTCMonth() === d.getUTCMonth()
    && s.getUTCDate() === d.getUTCDate();
  if (!sameDay) return true; // stored snapshot predates today's session
  const sMins = s.getUTCHours() * 60 + s.getUTCMinutes();
  return sMins < 14 * 60 + 30; // today's snapshot predates the published close
}

// Server -> client refresh contract: clients align their refresh tick to
// pollIntervalMs and only re-fetch data while pollActive (the session plus
// the EOD capture window) — after that the snapshot is final for the day.
function schedulerInfo() {
  return {
    pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
    pollActive: isPollingWindow() || isFinalCaptureWindow(),
  };
}

function startScheduler({ pollIntervalMs = DEFAULT_POLL_INTERVAL_MS } = {}) {
  (async () => {
    // Boot poll policy: MSE publishes end-of-day data and its pages don't change
    // after the session, so we only scrape on boot when it can actually return
    // something new — inside the polling window, inside the EOD capture window,
    // on a fresh install with no stored quotes, or when the newest stored quote
    // predates today's published close (all instances went cold before the
    // capture poll could run). Outside those cases the stored snapshot is final.
    try {
      const haveQuotes = Object.keys(await db.getAllQuotes()).length > 0;
      const missedEod = await missedEodCapture();
      if (!haveQuotes) {
        log.info('no stored quotes yet — bootstrap poll');
        await withTimeout(pollQuotes(), 180000, 'initial poll');
      } else if (isPollingWindow() || isFinalCaptureWindow()) {
        log.info('boot poll (inside the trading/capture window)');
        await withTimeout(pollQuotes(), 180000, 'initial poll');
      } else if (missedEod) {
        log.info('boot poll (missed EOD capture — stored data predates the close)');
        await withTimeout(pollQuotes(), 180000, 'initial poll');
      } else {
        log.info('boot poll skipped — market closed and stored data is final');
      }
    } catch (e) {
      log.error(`scheduler initial poll error: ${e.message}`);
    }
    try {
      if (isPollingWindow() || isFinalCaptureWindow() || await missedEodCapture() || !(await db.getAllIndices()).MBI10) await pollIndices();
    } catch (e) {
      log.error(`scheduler initial index error: ${e.message}`);
    }
    // Ensure the official movers snapshot exists for the latest session — even
    // outside the trading window (bounded by the guard inside) — and fire the
    // daily push notification when a new session's panels are available.
    await moversTick();
    // Spark series missing (new deploy / first boot)? Rebuild from stored
    // history — DB only, so it never pings MSE outside trading hours.
    try {
      const sparkSyms = Object.keys(state.sparks.series).length;
      const longest = Object.values(state.sparks.series).reduce((n, v) => Math.max(n, Array.isArray(v) ? v.length : 0), 0);
      // Two reasons to rebuild: the blob is missing symbols, or it predates the
      // 52-week window and is serving the lifetime series to a 64px glyph.
      if (sparkSyms < Math.max(5, Math.floor(getSymbols().length * 0.5)) || longest > SPARK_MAX_POINTS) {
        if (longest > SPARK_MAX_POINTS) log.info(`spark series predates the 52-week window (longest ${longest} pts) — rebuilding from DB`);
        await rebuildSparksFromDb();
      }
    } catch (e) {
      log.warn(`spark rebuild error: ${e.message}`);
    }
    // One-time backfill on first install: uses a DB flag so partial history
    // from a pre-empted container doesn't skip the full backfill.
    // Backfill fetches historical data which is safe to run anytime.
    try {
      const syms = getSymbols();
      const alreadyBackfilled = await db.getMeta('backfilled', null);
      if (syms.length && alreadyBackfilled === null) {
        log.info('first run — backfilling history for all symbols...');
        await withTimeout((async () => {
          for (let i = 0; i < syms.length; i++) {
            await backfillHistory(syms[i], 365);
          }
          // Also backfill index history (MBI10 + OMB)
          await backfillIndexHistory('MBI10');
          await backfillIndexHistory('OMB');
          await db.setMeta('backfilled', '1');
          log.info(`one-time backfill complete (${syms.length} symbols)`);
          // Re-poll so changes get computed from fresh history
          await pollQuotes();
          await pollIndices();
        })(), 600000, 'one-time backfill'); // 10 min timeout
      }
    } catch (e) {
      log.error(`one-time backfill error: ${e.message}`);
    }

    // One-time cleanup: remove stock quotes with no price (lastPrice is null).
    // Runs after the first poll so the quotes table is populated.
    try {
      const cleanupDone = await db.getMeta('cleanup_noprice', null);
      if (cleanupDone === null) {
        log.info('running one-time cleanup of no-price stocks...');
        const all = await db.getAllQuotes();
        const toRemove = Object.entries(all).filter(([, q]) => q.lastPrice == null);
        if (toRemove.length) {
          for (const [sym] of toRemove) {
            await db.deleteQuote(sym);
            log.info(`  removed ${sym} (no price)`);
          }
          // Also clean up the active symbol list
          const active = await db.getMeta('active', []);
          if (Array.isArray(active) && active.length) {
            const removed = new Set(toRemove.map(([s]) => s));
            const filtered = active.filter((s) => !removed.has(s));
            if (filtered.length !== active.length) {
              await db.setMeta('active', filtered);
            }
          }
          log.info(`cleanup removed ${toRemove.length} no-price stocks`);
        } else {
          log.info('cleanup: no no-price stocks found');
        }
        await db.setMeta('cleanup_noprice', '1');
      }
    } catch (e) {
      log.error(`cleanup error: ${e.message}`);
    }

    // Weekly financials warm-up (dividends view) — fire-and-forget job.
    await maybeBackfillFinancials();
    // Companies/favicons: the data is static (113 favicons already stored), so
    // the automatic monthly scrape is disabled. A forced re-crawl is still
    // available via the admin endpoints if a company ever rebrands.
  })();
  setInterval(async () => {
    // FX check runs on every tick regardless of market hours (daily guard
    // inside decides whether a fetch is actually due).
    await maybeRefreshFX();
    if (isPollingWindow()) {
      await pollQuotes();
      await pollIndices();
      await moversTick();
    } else if (eodCaptureDue()) {
      // One guaranteed poll after the window closes so the published close
      // is always captured, even when the last in-window tick ran early.
      markEodCaptured();
      log.info('EOD capture poll (post-close)');
      await pollQuotes();
      await pollIndices();
      await moversTick();
    } else {
      // Outside the session: cheap guarded check so a cold start after hours
      // still fills the movers snapshot for the completed session.
      await moversTick();
    }
  }, pollIntervalMs);
  // Prime the FX cache at boot so the chip has data on first paint.
  maybeRefreshFX();
  log.info(`scheduler initial poll done; live polling every ${pollIntervalMs / 1000}s while the session runs, plus one EOD capture poll after close (14:30-16:00)`);
}

// Fetch and cache financial data for a symbol. Cached for 24h.
async function getFinancials(symbol) {
  const cached = await db.getFinancials(symbol);
  const TTL = 24 * 60 * 60 * 1000; // 24 hours
  if (cached && (Date.now() - cached.fetchedAt) < TTL) {
    return cached.data;
  }
  try {
    const data = await fetchFinancialData(symbol);
    await db.setFinancials(symbol, data);
    return data;
  } catch (e) {
    log.error(`getFinancials ${symbol} error: ${e.message}`);
    // Return stale cache if scrape fails
    if (cached) return cached.data;
    return { financialData: null, financialRatios: null };
  }
}

// Official MSE homepage movers (Добитници/Губитници/Најтргувани), scraped
// during the trading session so the dashboard strip matches the exchange.
// Returns the panels payload only (no bookkeeping fields) — null when nothing
// is stored yet, so clients can fall back instead of showing empty cards.
async function getMovers() {
  const m = await db.getMovers();
  return m ? m.data : null;
}

// Refetch the movers panels and persist only when they actually changed
// (MSE updates them a few times during the session — same change-detection
// philosophy as the quote poller).
async function refreshMovers() {
  try {
    const movers = await fetchMovers();
    // Record the FETCH time (not the last content change). The change-detection
    // write below only moves when the numbers differ, so it can't be used to
    // tell whether we've already pulled the final post-close panels.
    await db.setMeta('movers_fetched_at', Date.now());
    const json = JSON.stringify(movers);
    const prev = await db.getMovers();
    if (!prev || JSON.stringify(prev.data) !== json) {
      await db.setMovers(movers);
      log.info(`movers refreshed: ${movers.winners.length}W/${movers.losers.length}L/${movers.mostTraded.length}MT`);
    }
  } catch (e) {
    log.error(`refreshMovers: ${e.message}`);
  }
}

// Skopje ms of the most recent session-close deadline (14:30) that has already
// passed — the point after which MSE's panels are final for that session.
function lastSessionCloseMs() {
  const now = nowSkopje();
  const mins = now.getUTCHours() * 60 + now.getUTCMinutes();
  const d = new Date(now.getTime());
  if (mins < 14 * 60 + 30) d.setUTCDate(d.getUTCDate() - 1); // today's deadline not reached yet
  for (let i = 0; i < 10; i++) {
    d.setUTCHours(14, 30, 0, 0);
    if (isTradingDay(d)) return d.getTime();
    d.setUTCDate(d.getUTCDate() - 1);
  }
  return 0;
}

// Bounded movers refresh (mirrors maybeRefreshFX). Inside the session we fetch
// on every tick (the panels move intraday); outside it we only fetch when the
// stored snapshot predates the latest completed session — so a deploy after
// hours still populates them once, and cold starts can't hammer MSE.
async function maybeRefreshMovers() {
  try {
    const inWindow = isPollingWindow() || isFinalCaptureWindow();
    const [stored, checkedAt, fetchedAt] = await Promise.all([
      db.getMovers(),
      db.getMeta('movers_checked_at', 0),
      db.getMeta('movers_fetched_at', 0),
    ]);
    const has = !!(stored && stored.data && Array.isArray(stored.data.winners));
    if (!inWindow) {
      // Final once the panels have actually been PULLED after the session-close
      // deadline (14:30) — not merely "stored", because a cold start / off-hours
      // cron can run before the EOD publish. If we haven't fetched since the
      // close, refresh (short throttle) so the final numbers are never missed.
      const fetchedAfterClose = typeof fetchedAt === 'number' && fetchedAt >= lastSessionCloseMs();
      if (has && fetchedAfterClose) return;
      const checked = typeof checkedAt === 'number' ? checkedAt : 0;
      if (Date.now() - checked < 10 * 60 * 1000) return;
    }
    await db.setMeta('movers_checked_at', Date.now());
    await refreshMovers();
  } catch (e) {
    log.warn(`maybeRefreshMovers: ${e.message}`);
  }
}

// ---- push notifications (daily movers + watchlist) ----
async function savePushSubscription(sub) { return db.upsertPushSubscription(sub); }
async function removePushSubscription(endpoint) { return db.deletePushSubscription(endpoint); }
async function countPushSubscriptions() { return (await db.getPushSubscriptions()).length; }

// A single push send, bounded by a timeout. Without this, one hung push
// endpoint stalls the sequential send loop — on serverless the function is
// frozen once the response is sent, so the subscribers queued behind the hang
// would silently never receive the notification.
const PUSH_SEND_TIMEOUT_MS = Number(process.env.PUSH_SEND_TIMEOUT_MS) || 12000;
function sendPushRaw(sub, payload) {
  return withTimeout(
    webpush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, JSON.stringify(payload)),
    PUSH_SEND_TIMEOUT_MS,
    'push send'
  );
}

// Immediate confirmation push right after a client subscribes — validates the
// whole pipeline instantly instead of waiting for the next session close.
async function sendTestPush(subscription, lang) {
  if (!pushEnabled) return false;
  const mk = lang !== 'en';
  const payload = {
    title: mk ? 'MSE Berza — известувањата се вклучени ✅' : 'MSE Berza — notifications enabled ✅',
    body: mk
      ? 'Ќе те известуваме по секоја нова трговска сесија со добитниците / губитниците / најтргуваните и твоите ★ акции.'
      : 'You will be notified after each new trading session with the winners / losers / most-traded and your ★ watchlist.',
    url: '/',
    tag: 'mse-push-welcome',
  };
  try {
    await sendPushRaw(subscription, payload);
    log.info('push: welcome notification sent');
    return true;
  } catch (e) {
    log.warn(`push: welcome send failed (${(e && (e.statusCode || e.message)) || 'unknown'})`);
    return false;
  }
}

// Admin: send a one-off test notification to every active subscriber.
// Expired subscriptions (404/410) are pruned. Returns a small summary.
async function broadcastPush() {
  if (!pushEnabled) return { enabled: false, total: 0, sent: 0, failed: 0, dropped: 0 };
  const subs = await db.getPushSubscriptions();
  let sent = 0, failed = 0, dropped = 0;
  for (const sub of subs) {
    const mk = sub.lang !== 'en';
    const payload = {
      title: mk ? 'MSE Berza — тест известување 🔔' : 'MSE Berza — test notification 🔔',
      body: mk
        ? 'Известувањата се активни ✅ Ќе добиваш дневен преглед (добитници/губитници/најтргувани) по затворање на сесијата, плус твоите ★ акции.'
        : 'Notifications are active ✅ You will get a daily recap (winners/losers/most-traded) after the session closes, plus your ★ watchlist.',
      url: '/',
      tag: 'mse-push-test',
    };
    try {
      await sendPushRaw(sub, payload);
      sent++;
    } catch (e) {
      const code = e && e.statusCode;
      if (code === 404 || code === 410) { await db.deletePushSubscription(sub.endpoint); dropped++; }
      else { failed++; log.warn(`push broadcast failed (${code || (e && e.message) || 'unknown'})`); }
    }
  }
  log.info(`push broadcast: ${sent} sent, ${failed} failed, ${dropped} dropped (of ${subs.length})`);
  return { enabled: true, total: subs.length, sent, failed, dropped };
}

// Notification price: closing/avg price with the two decimals dropped (integer).
function fmtPrice(v) {
  if (v == null || isNaN(v)) return '—';
  return Math.trunc(Number(v)).toLocaleString('en-US');
}

// One notification per subscriber: the day's official winners/losers/most
// traded, plus that subscriber's own watchlist — each shown with its closing
// price (no decimals).
function buildPushPayload(lang, movers, watchRows) {
  const mk = lang !== 'en';
  const line = (label, rows) => {
    const items = (rows || []).slice(0, 3).map((r) => `${r.symbol} ${fmtPrice(r.avgPrice)}`);
    return `${label}: ${items.length ? items.join(', ') : (mk ? 'нема' : 'none')}`;
  };
  const parts = [
    line(mk ? 'Добитници' : 'Winners', movers.winners),
    line(mk ? 'Губитници' : 'Losers', movers.losers),
    line(mk ? 'Најтргувани' : 'Most traded', movers.mostTraded),
  ];
  if (watchRows && watchRows.length) {
    parts.push(`★ ${mk ? 'Твои акции' : 'Your watchlist'}: ${watchRows.slice(0, 5).map((r) => `${r.symbol} ${fmtPrice(r.price)}`).join(', ')}`);
  }
  return {
    title: `${mk ? 'Нови берзански резултати' : 'New market results'} · ${movers.asOf}`,
    body: parts.join('\n'),
    url: '/',
    tag: `mse-movers-${movers.asOf}`,
  };
}

async function sendMoversNotifications(movers, opts = {}) {
  if (!pushEnabled) return { enabled: false, total: 0, sent: 0, failed: 0, dropped: 0 };
  const subs = await db.getPushSubscriptions();
  const quotes = await db.getAllQuotes();
  let sent = 0, failed = 0, dropped = 0;
  for (const sub of subs) {
    if (!opts.force && sub.lastNotifiedDay === movers.asOf) continue;
    const watchRows = (sub.watchlist || [])
      .map((s) => quotes[s])
      .filter((q) => q && (q.avgPrice != null || q.lastPrice != null))
      .map((q) => ({ symbol: q.symbol, price: q.avgPrice != null ? q.avgPrice : q.lastPrice }));
    const payload = buildPushPayload(sub.lang, movers, watchRows);
    try {
      await sendPushRaw(sub, payload);
      await db.markPushNotified(sub.endpoint, movers.asOf);
      sent++;
    } catch (e) {
      const code = e && e.statusCode;
      if (code === 404 || code === 410) { await db.deletePushSubscription(sub.endpoint); dropped++; }
      else { failed++; log.warn(`push send failed (${code || (e && e.message) || 'unknown'})`); }
    }
  }
  if (sent || dropped || failed) log.info(`movers push: ${sent} sent, ${failed} failed, ${dropped} dropped (of ${subs.length})`);
  return { enabled: true, total: subs.length, sent, failed, dropped, asOf: movers.asOf };
}

// Admin: push the current day's movers recap to every active subscriber now,
// bypassing the once-per-day dedupe (used by /api/admin/push-test?type=movers).
async function broadcastMovers() {
  const stored = await db.getMovers();
  if (!stored || !stored.data || !stored.data.asOf) {
    return { enabled: !!pushEnabled, total: 0, sent: 0, failed: 0, dropped: 0, error: 'no movers data yet' };
  }
  return sendMoversNotifications(stored.data, { force: true });
}

// The session closes at 14:00 and MSE publishes the end-of-day numbers shortly
// after. We hold the recap until 15:00 Skopje so it always carries the final
// figures — by then the EOD capture poll has re-pulled the panels this tick.
const NOTIFY_AFTER_MIN = 15 * 60;

// Send once per new session's panels — only after the market has closed AND the
// day's final data has been pulled. Deduped globally (meta) + per subscriber.
async function maybeNotifyMovers(movers) {
  if (!pushEnabled || !movers || !movers.asOf) return;
  const now = nowSkopje();
  if (!isTradingDay(now)) return;              // no new session on weekends/holidays
  if (isPollingWindow()) return;               // the session is still running
  const mins = now.getUTCHours() * 60 + now.getUTCMinutes();
  if (mins < NOTIFY_AFTER_MIN) return;         // wait for the EOD publication
  const already = await db.getMeta('movers_notified_day', null);
  if (already === movers.asOf) return;
  const res = await sendMoversNotifications(movers);
  // Mark the day done ONLY when nothing failed. A transient push-service error
  // (or a timeout) must be retried by the next tick / cron slot; per-subscriber
  // dedupe means already-notified devices are skipped, so retries never dupe.
  if ((res.failed || 0) === 0) {
    await db.setMeta('movers_notified_day', movers.asOf);
    log.info(`movers notify complete for ${movers.asOf} — ${res.sent} sent, ${res.dropped} dropped`);
  } else {
    log.warn(`movers notify incomplete for ${movers.asOf} — ${res.failed} failed, will retry`);
  }
}

// Called on every scheduler tick + boot: refresh the panels (guarded) then
// notify if a new session's data is available.
async function moversTick() {
  await maybeRefreshMovers();
  try {
    const stored = await db.getMovers();
    if (stored && stored.data) await maybeNotifyMovers(stored.data);
  } catch (e) {
    log.warn(`movers notify: ${e.message}`);
  }
}

// Compute a BUY/HOLD/SELL rating for each active symbol, using the same
// logic the frontend analysis tab uses. Returns { symbol -> { rating, score, maxScore } }.
async function computeRatings() {
  const quotes = await db.getAllQuotes();
  const activeSet = new Set(state.symbols);
  // Compute market median P/E for relative comparison
  const allPEs = Object.values(quotes).filter(q => activeSet.has(q.symbol) && q.peRatio != null && q.peRatio > 0).map(q => q.peRatio).sort((a,b) => a-b);
  const medianPE = allPEs.length ? allPEs[Math.floor(allPEs.length / 2)] : 15;

  const out = {};
  for (const [sym, q] of Object.entries(quotes)) {
    if (!activeSet.has(sym)) continue;
    let score = 0, maxScore = 0;
    const price = q.lastPrice;
    // 1. P/E vs market median
    if (q.peRatio != null && q.peRatio > 0) {
      maxScore++;
      if (q.peRatio < medianPE) score++;  // below market average
      else if (q.peRatio > medianPE * 2) score--;  // very expensive
    }
    // 2. Daily change
    if (q.dailyChange != null && q.lastPrice != null && q.lastPrice > 0) {
      maxScore++;
      const chgPct = q.dailyChange / q.lastPrice * 100;
      if (chgPct > 0) score++;
      else if (chgPct < -1) score--;
    }
    // 3. 52-week change
    if (q.week52Chg != null) {
      maxScore++;
      if (q.week52Chg > 0) score++;
      else if (q.week52Chg < -15) score--;
    }
    // 4. 52-week position (value zone)
    if (q.week52Max && q.week52Min && q.week52Max > q.week52Min && price) {
      maxScore++;
      const pos = (price - q.week52Min) / (q.week52Max - q.week52Min);
      if (pos < 0.75) score++;     // not near peak
      else score--;                 // near peak
    }
    // 5. Volume activity
    if (q.volume != null && price) {
      maxScore++;
      if (q.volume > 100) score++;
      else if (q.volume < 5) score--;
    }
    const pct = maxScore > 0 ? Math.round((score / maxScore) * 100) : 50;
    out[sym] = { score, maxScore, pct: Math.max(0, Math.min(100, pct)) };
  }
  return out;
}

module.exports = {
  markReady,
  init,
  getSymbols,
  getQuotes,
  getCompanies,
  getSpark,
  getSparks,
  sparkClosesOf,
  rebuildSparksFromDb,
  dailyBackfillStep,
  deepIndexBackfillStep,
  getHistory,
  getFinancials,
  getMovers,
  refreshMovers,
  maybeRefreshMovers,
  moversTick,
  savePushSubscription,
  removePushSubscription,
  countPushSubscriptions,
  sendTestPush,
  broadcastPush,
  broadcastMovers,
  sendMoversNotifications,
  maybeNotifyMovers,
  pushEnabled,
  getIndices,
  pollQuotes,
  pollIndices,
  backfillHistory,
  deepBackfillStep,
  backfillIndexHistory,
  startBackfillAllJob,
  startFinancialsBackfillJob,
  startCompaniesBackfillJob,
  attachCompanySites,
  startFaviconBackfillJob,
  patchQuoteFavs,
  computeDividends,
  getJob,
  startScheduler,
  schedulerInfo,
  missedEodCapture,
  isMarketOpen,
  computeRatings,
  refreshMacro: macroLib.refreshMacro,
  getMacro: macroLib.getMacro,
};

// lastPoll is a getter over internal state so server.js can
// read it without direct access to the module's internal state.
Object.defineProperty(module.exports, 'lastPoll', {
  get() { return state.lastPoll; },
  enumerable: true,
});
