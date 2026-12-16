// 0~2DTE 근월물 수집 테스트 — node railway/near-dte.test.mjs
// CBOE fetch를 가짜로 바꿔 analyzeSymbol 전체를 돌린다 (네트워크 없음).
import assert from 'node:assert/strict';
import { filterOptionsScreener, aggregateByExpiry, expiryCloseMs, SCREENER_MIN_DTE } from './vanna_analyzer.js';
import { analyzeSymbol } from './screener-engine.js';

// 이 테스트는 CBOE 형태의 가짜 응답을 쓰므로 어댑터를 cboe 경로로 고정하고 캐시를 끈다
process.env.OPTIONS_PROVIDER = 'cboe';
process.env.OPTIONS_CACHE_TTL_MS = '0';

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ✓', name); }
  catch (e) { fail++; console.log('  ✗', name, '\n    ', e.message); }
}

const DAY = 86_400_000;
const ymd = ms => new Date(ms).toISOString().slice(0, 10);
const occ = (sym, date, type, strike) =>
  `${sym}${date.slice(2, 4)}${date.slice(5, 7)}${date.slice(8, 10)}${type}${String(Math.round(strike * 1000)).padStart(8, '0')}`;

const now = Date.now();
const nearDate = ymd(now + DAY);        // 내일 만기 → DTE 1~2
const farDates = [10, 17, 24, 31].map(d => ymd(now + d * DAY));
const SPOT = 100;

function chain(dates) {
  const opts = [];
  for (const d of dates) {
    for (const k of [90, 95, 100, 105, 110]) {
      opts.push({ option: occ('TST', d, 'C', k), open_interest: 1000, volume: 10, iv: 0.3, delta: 0.5, theo: 1, gamma: 0.05 });
      opts.push({ option: occ('TST', d, 'P', k), open_interest: 800,  volume: 10, iv: 0.32, delta: -0.5, theo: 1, gamma: 0.05 });
    }
  }
  return opts;
}

console.log('0~2DTE 수집');

await t('기본 필터는 예전처럼 3DTE부터', () => {
  assert.equal(SCREENER_MIN_DTE, 3);
  const kept = filterOptionsScreener(chain([nearDate, farDates[0]]));
  assert.ok(kept.every(o => !o.option.includes(nearDate.slice(2).replaceAll('-', ''))));
  assert.equal(kept.length, 10);
});

await t('minDte=0이면 근월물도 집계', () => {
  const rows = aggregateByExpiry(chain([nearDate, farDates[0]]), SPOT, { minDte: 0 });
  assert.deepEqual(rows.map(r => r.expiry_date).sort(), [nearDate, farDates[0]].sort());
  const near = rows.find(r => r.expiry_date === nearDate);
  assert.ok(near.dte >= 0 && near.dte < 3, `near dte ${near.dte}`);
  assert.ok(near._strikeRows.length === 5);
});

await t('만기 마감 시각: 겨울 16:00 ET = 21:00 UTC, 여름 = 20:00 UTC', () => {
  assert.equal(new Date(expiryCloseMs('2026-12-18')).toISOString(), '2026-12-18T21:00:00.000Z');
  assert.equal(new Date(expiryCloseMs('2026-07-17')).toISOString(), '2026-07-17T20:00:00.000Z');
  assert.equal(new Date(expiryCloseMs('2026-03-09')).toISOString(), '2026-03-09T20:00:00.000Z'); // 3/8 서머타임 시작 다음날
  assert.equal(new Date(expiryCloseMs('2026-11-02')).toISOString(), '2026-11-02T21:00:00.000Z'); // 11/1 서머타임 끝 다음날
});

// CBOE fetch 가짜로 바꾸기
const realFetch = globalThis.fetch;
globalThis.fetch = async () => ({
  ok: true,
  json: async () => ({ data: { current_price: SPOT, options: chain([nearDate, ...farDates]) } }),
});

await t('analyzeSymbol: 기존 rows는 3DTE부터, 근월물은 nearRows로 따로', async () => {
  const r = await analyzeSymbol('TST');
  assert.ok(r.rows.every(x => x.dte >= 3), 'rows에 근월물 없음');
  assert.equal(r.rows.length, farDates.length);
  assert.equal(r.nearRows.length, 1);
  assert.equal(r.nearRows[0].expiry_date, nearDate);
  assert.ok(typeof r.nearRows[0].strike_data === 'string', '스트라이크 데이터 저장');
  assert.equal(r.saveRows.length, farDates.length + 1);
  assert.equal(r.saveRows[0].expiry_date, nearDate);
});

await t('analyzeSymbol: 콜월 집계는 근월물 없이 예전과 같음', async () => {
  const withNear = await analyzeSymbol('TST');
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({ data: { current_price: SPOT, options: chain(farDates) } }),
  });
  const without = await analyzeSymbol('TST');
  assert.deepEqual(withNear.callWall, without.callWall);
  assert.deepEqual(withNear.squeeze, without.squeeze);
  assert.deepEqual(withNear.vannaMetrics, without.vannaMetrics);
  assert.deepEqual(withNear.rows, without.rows);
  assert.equal(without.nearRows.length, 0);
});

globalThis.fetch = realFetch;
console.log(`\n결과: ${pass} 통과, ${fail} 실패`);
if (fail) process.exit(1);
