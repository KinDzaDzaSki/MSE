// NBRM daily FX middle rates (EUR/USD) via the National Bank's own JSON
// web-service — the same endpoint their Knockout page calls. No HTML parsing.
//
// Verified live 2026-11-23 (the old SOAP-style service is gone):
//   GET https://www.nbrm.mk/KLServiceNOV/GetExchangeRate
//       ?StartDate=23.11.2026&EndDate=23.11.2026&format=json
//   → [{ rBr: 218, datum: "2026-11-23T00:00:00", oznaka: "EUR",
//        nomin: 1, sreden: 61.5942, nazivMak: "евро", nazivAng: "Euro" }, ...]
//   The legacy POST https://www.nbrm.mk/services/ExchangeRates.asmx/GetEXRates
//   now answers 500 (ASP.NET Runtime Error) — do not go back to it.
const NBRM_URL = 'https://www.nbrm.mk/KLServiceNOV/GetExchangeRate';

const db = require('./db');
const log = require('./logger');

function ddmmyyyy(d) {
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  return `${dd}.${mm}.${d.getFullYear()}`;
}

// Skopje calendar date as YYYY-MM-DD (cache key + tooltip source).
function todayKey() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Skopje', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
}

// Fetch the latest available rate list (7-day window = weekend/holiday safe).
async function fetchFX() {
  const end = new Date();
  const start = new Date(end);
  start.setDate(start.getDate() - 7);
  const url = `${NBRM_URL}?StartDate=${ddmmyyyy(start)}&EndDate=${ddmmyyyy(end)}&format=json`;
  const res = await fetch(url, {
    headers: {
      Accept: 'application/json',
      'User-Agent': 'Mozilla/5.0 (compatible; MSEClone/1.0)',
    },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`NBRM HTTP ${res.status}`);
  const json = await res.json();
  // Flat array, one row per currency per day, newest days last.
  const rows = (Array.isArray(json) ? json : []).filter(
    (r) => r && r.oznaka && r.sreden != null
  );
  if (!rows.length) throw new Error('NBRM returned no rate rows');
  const latestDate = rows.reduce(
    (m, r) => (String(r.datum) > m ? String(r.datum) : m),
    ''
  );
  const latest = rows.filter((r) => String(r.datum) === latestDate);
  const find = (code) => latest.find((r) => r.oznaka === code);
  const eur = find('EUR');
  const usd = find('USD');
  if (!eur || !usd) throw new Error('EUR/USD missing from NBRM list');
  const rate = (r) => Number(r.sreden) / (Number(r.nomin) || 1);
  // Full list for the /kursna-lista page + the FX popover (same fetch).
  // The current service publishes the middle rate only — buy/sell stay null
  // rather than being invented.
  const all = latest.map((r) => ({
    code: r.oznaka,
    name: r.nazivMak,
    nameEn: r.nazivAng,
    unit: Number(r.nomin) || 1,
    buy: null,
    mid: rate(r),
    sell: null,
  })).filter((r) => Number.isFinite(r.mid));
  return {
    eur: +rate(eur).toFixed(4),
    usd: +rate(usd).toFixed(4),
    date: latestDate.slice(0, 10), // ISO date of the list
    all,
  };
}

// Daily guard: refresh when the cached list is older than today AND the last
// attempt is older than 6h (avoids hammering on weekends when NBRM publishes
// nothing new). No hardcoded fallback — only real NBRM values are served;
// before the first successful fetch the chip shows dashes.
const CHECK_INTERVAL = 6 * 60 * 60 * 1000;
const MISSING_LIST_RETRY = 10 * 60 * 1000; // if the full list is absent, retry sooner

async function maybeRefreshFX() {
  try {
    const [listDate, checkedAt, cachedList] = await Promise.all([
      db.getMeta('fx_date', null),
      db.getMeta('fx_checked_at', 0),
      db.getMeta('fx_all', null),
    ]);
    const checked = typeof checkedAt === 'number' ? checkedAt : 0;
    const hasList = Array.isArray(cachedList) && cachedList.length > 0;
    if (listDate === todayKey() && hasList) return; // today's list already cached
    // The full list can be missing on installs created before it was cached —
    // retry those sooner than the normal daily guard.
    if (Date.now() - checked < (hasList ? CHECK_INTERVAL : MISSING_LIST_RETRY)) return;
    await db.setMeta('fx_checked_at', Date.now());
    log.info('fetching NBRM FX rates...');
    try {
      const fx = await fetchFX();
      // All four values land together (see setMetaMany) and the guard is
      // stamped only after they have, so a frozen invocation leaves a
      // retryable state instead of a half-written cache.
      await db.setMetaMany({
        fx_eur: fx.eur,
        fx_usd: fx.usd,
        fx_date: fx.date || todayKey(),
        fx_all: fx.all || [],
      });
      log.info(`FX ready: EUR ${fx.eur} USD ${fx.usd} (${fx.date}) — ${(fx.all || []).length} currencies cached`);
    } catch (e) {
      await db.setMeta('fx_checked_at', Date.now()).catch(() => {});
      throw e;
    }
  } catch (e) {
    log.warn(`FX refresh failed (serving last cached): ${e.message}`);
  }
}

async function getFX() {
  const [eur, usd, date] = await Promise.all([
    db.getMeta('fx_eur', null),
    db.getMeta('fx_usd', null),
    db.getMeta('fx_date', null),
  ]);
  return { eur, usd, date };
}

// Full NBRM list (buy/mid/sell) for the cached date.
async function getFXList() {
  const [list, date] = await Promise.all([
    db.getMeta('fx_all', []),
    db.getMeta('fx_date', null),
  ]);
  return { list: Array.isArray(list) ? list : [], date };
}

module.exports = { fetchFX, maybeRefreshFX, getFX, getFXList };
