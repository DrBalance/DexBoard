// SPX 체인 저장 형태 테스트 — node railway/spx-chain.test.mjs (네트워크 없음)
import assert from 'node:assert/strict';
import { buildSpxPayload, impliedSpotFromParity, SPX_STRIKE_RANGE } from './spx-chain.js';
import { chainParams } from './option-chain.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ✓', name); }
  catch (e) { fail++; console.log('  ✗', name, '\n    ', e.message); }
}

const DAY = 86_400_000;
const ymd = ms => new Date(ms).toISOString().slice(0, 10);
const occ = (root, date, type, strike) =>
  `${root}${date.slice(2, 4)}${date.slice(5, 7)}${date.slice(8, 10)}${type}${String(Math.round(strike * 1000)).padStart(8, '0')}`;

const SPOT = 7000;
const d1 = ymd(Date.now() + 5 * DAY), d2 = ymd(Date.now() + 20 * DAY);
const opts = [];
for (const [root, d] of [['SPXW', d1], ['SPX', d2], ['SPXW', d2]]) {
  for (let K = 5000; K <= 9000; K += 100) {
    for (const type of ['C', 'P']) {
      const intrinsic = type === 'C' ? Math.max(SPOT - K, 0) : Math.max(K - SPOT, 0);
      opts.push({ option: occ(root, d, type, K), iv: 0.2, delta: 0, gamma: 0,
                  theo: intrinsic + 30, open_interest: 100, volume: 1, bid: 0, ask: 0 });
    }
  }
}

console.log('\n[SPX 체인]');
t('SPX·SPXW 같은 만기는 한 만기로 합쳐짐', () => {
  const p = buildSpxPayload(opts, SPOT, 700, { date: '2026-12-17' });
  assert.equal(p.expiries.length, 2);
  const e2 = p.expiries.find(e => e.expiry_date === d2);
  assert.equal(e2.strikes.find(s => s.strike === 7000).call_oi, 200);
});
t('현재가 ±20% 행사가만 저장', () => {
  const p = buildSpxPayload(opts, SPOT, 700);
  const ks = p.expiries.flatMap(e => e.strikes.map(s => s.strike));
  assert.ok(Math.min(...ks) >= SPOT * (1 - SPX_STRIKE_RANGE) && Math.max(...ks) <= SPOT * (1 + SPX_STRIKE_RANGE));
});
t('비율 저장 (SPX ÷ SPY)', () => {
  const p = buildSpxPayload(opts, SPOT, 700);
  assert.equal(p.ratio, 10);
});
t('비율이 이상하면 저장하지 않음', () => {
  assert.throws(() => buildSpxPayload(opts, SPOT, 300), /비율 이상/);
  assert.throws(() => buildSpxPayload(opts, null, 700), /현재가 없음/);
});
t('풋콜 패리티로 현재가 추정', () => {
  const s = impliedSpotFromParity(opts);
  assert.ok(Math.abs(s - SPOT) < 1e-9, String(s));
});
t('체인 범위 요청: dte를 주면 expiration=all을 빼고 cached 유지', () => {
  const p = chainParams({ dte: '0-62', minOpenInterest: 1 }, 'cached', '');
  assert.equal(p.get('dte'), '0-62'); assert.equal(p.get('expiration'), null); assert.equal(p.get('mode'), 'cached');
  const q = chainParams({}, 'cached', '5min');
  assert.equal(q.get('expiration'), 'all'); assert.equal(q.get('maxage'), '5min');
  assert.throws(() => chainParams({ dte: '0-62&x=1' }), /잘못된/);
});

console.log(`\n결과: ${pass} 통과, ${fail} 실패`);
if (fail) process.exit(1);
