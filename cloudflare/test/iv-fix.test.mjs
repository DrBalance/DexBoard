// 절반 ATM IV 찾기 테스트 — node cloudflare/test/iv-fix.test.mjs
import assert from 'node:assert/strict';
import { detectHalved } from '../src/iv-fix.js';
import { aggregateByExpiry } from '../../railway/vanna_analyzer.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ✓', name); }
  catch (e) { fail++; console.log('  ✗', name, '\n    ', e.message); }
}

const sd = (...rows) => JSON.stringify(rows.map(([strike, call_iv, put_iv]) => ({ strike, call_iv, put_iv })));

t('스큐 +2: 콜 IV만 있던 행 → 그 행사가 콜 IV로', () => {
  const f = detectHalved({ atm_iv: 0.0605, iv_skew: 2, spot_price: 6000, strike_data: sd([5995, 0.121, null], [6000, 0.1210, null], [6005, 0.12, 0.13]) });
  assert.deepEqual(f, { atm_iv: 0.121, iv_skew: 0, reason: 'skew' });
});

t('스큐 −2이고 행사가 정보가 없으면 atm_iv × 2', () => {
  const f = detectHalved({ atm_iv: 0.2, iv_skew: -2, spot_price: null, strike_data: null });
  assert.deepEqual(f, { atm_iv: 0.4, iv_skew: 0, reason: 'skew' });
});

t('스큐 0(OI 적음) + ATM 근처 풋 IV만 → 고침', () => {
  const f = detectHalved({ atm_iv: 0.175, iv_skew: 0, spot_price: 50.2, strike_data: sd([45, 0.4, 0.41], [50, null, 0.35], [55, 0.3, 0.31]) });
  assert.deepEqual(f, { atm_iv: 0.35, iv_skew: 0, reason: 'strike' });
});

t('스큐 0인데 양쪽 IV 평균과 같으면 맞는 값', () => {
  const f = detectHalved({ atm_iv: 0.30, iv_skew: 0, spot_price: 50, strike_data: sd([50, 0.30, 0.30], [55, 0.28, 0.29]) });
  assert.equal(f, null);
});

t('한쪽 IV ÷ 2와 양쪽 평균이 둘 다 맞으면 애매로 둔다', () => {
  const f = detectHalved({ atm_iv: 0.15, iv_skew: 0, spot_price: 50, strike_data: sd([50, 0.15, 0.15], [51, 0.30, null]) });
  assert.deepEqual(f, { ambiguous: true });
});

t('스큐가 0도 ±2도 아니면 맞는 값 (행사가 정보를 보지 않음)', () => {
  assert.equal(detectHalved({ atm_iv: 0.06, iv_skew: 0.05, spot_price: 50, strike_data: sd([50, 0.12, null]) }), null);
});

t('이미 고친 값은 다시 걸리지 않는다', () => {
  const fixed = detectHalved({ atm_iv: 0.121, iv_skew: 0, spot_price: 6000, strike_data: sd([6000, 0.121, null]) });
  assert.equal(fixed, null);
});

t('atm_iv 없음 → 건드리지 않음', () => {
  assert.equal(detectHalved({ atm_iv: null, iv_skew: 2 }), null);
});

t('지금 계산식과 맞물림: 예전처럼 절반이던 값을 지금 계산하는 값으로 되돌린다', () => {
  const date = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
  const occ = (type, k) => `ABC${date.slice(2).replaceAll('-', '')}${type}${String(k * 1000).padStart(8, '0')}`;
  const opt = (type, k, iv) => ({ option: occ(type, k), iv, open_interest: 400, volume: 0, theo: 1, delta: 0.5, gamma: 0.01 });
  const options = [opt('C', 95, 0.33), opt('P', 95, 0.35), opt('P', 100, 0.3123), opt('C', 105, 0.29), opt('P', 105, 0.30)];
  const r = aggregateByExpiry(options, 100)[0];
  const strikeData = r._strikeRows.map(s => ({ strike: s.strike, call_iv: s.call_iv, put_iv: s.put_iv, avg_iv: s.avg_iv }));
  const oldAtm = +((0 + 0.3123) / 2).toFixed(4);   // 예전 식: (콜 0 + 풋) ÷ 2
  const f = detectHalved({ atm_iv: oldAtm, iv_skew: 0, spot_price: 100, strike_data: JSON.stringify(strikeData) });
  assert.equal(f.atm_iv, +r.atm_iv.toFixed(4));
  assert.equal(f.iv_skew, r.iv_skew);
});

console.log(`\n${pass} 통과, ${fail} 실패`);
if (fail) process.exit(1);
