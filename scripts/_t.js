
const { fetchHistory } = require('../lib/scraper');
(async () => {
  for (const sym of ['11OK','APTK','GRSN','BIM']) {
    for (const [f,t] of [['12/08/2026','12/11/2026'],['12/09/2026','12/11/2026']]) {
      try {
        const rows = await fetchHistory(sym, f, t);
        console.log(sym, f, '->', rows.length, 'rows', rows.slice(0,3).map(r=>r.date).join(','));
      } catch (e) { console.log(sym, f, 'ERR', e.message, 'retryable=', !!e.retryable); }
    }
  }
  // concurrency 8, the shape the repair uses
  const syms = ['11OK','APTK','GRSN','BIM','ATPP','BANA','BLTU','CBNG'];
  const out = await Promise.all(syms.map(async (s) => {
    try { const r = await fetchHistory(s, '12/08/2026', '12/11/2026'); return [s, r.length]; }
    catch (e) { return [s, 'ERR:' + e.message]; }
  }));
  console.log('concurrent:', JSON.stringify(out));
})();
