// DEX 풋 델타·ATM IV 테스트 — node railway/dex-delta.test.mjs (네트워크 없음)
import assert from 'node:assert/strict';
import { calcGreeks, calcDex, calcLevelDex, aggregateByExpiry } from './vanna_analyzer.js';
import { buildLegs, exposures } from '../frontend/js/judge-engine.js';
import { levelDex } from '../frontend/js/level-dex.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ✓', name); }
  catch (e) { fail++; console.log('  ✗', name, '\n    ', e.message); }
}
const near = (a, b, tol, m = '') => assert.ok(Math.abs(a - b) <= tol, `${m} ${a} vs ${b}`);

// 테스트 안에서 따로 만든 정규분포 (심프슨 적분) — 구현 코드의 근사식과 독립
const pdf = x => Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI);
function cdf(x) {
  if (x < -10) return 0; if (x > 10) return 1;
  const n = 2000, h = x / n; let s = pdf(0) + pdf(x);
  for (let i = 1; i < n; i++) s += pdf(i * h) * (i % 2 ? 4 : 2);
  return 0.5 + s * h / 3;
}
function price(put, S, K, T, v, r = 0.05) {
  const d1 = (Math.log(S / K) + (r + v * v / 2) * T) / (v * Math.sqrt(T)), d2 = d1 - v * Math.sqrt(T);
  const D = Math.exp(-r * T);
  return put ? K * D * cdf(-d2) - S * cdf(-d1) : S * cdf(d1) - K * D * cdf(d2);
}
const numDelta = (put, S, K, T, v) => (price(put, S + 0.01, K, T, v) - price(put, S - 0.01, K, T, v)) / 0.02;

const CASES = [];
for (const S of [100, 140, 735]) for (const m of [0.7, 0.9, 0.98, 1, 1.02, 1.1, 1.3])
  for (const dte of [1, 7, 30, 120]) for (const iv of [0.12, 0.45, 0.9]) CASES.push([S, S * m, dte, iv]);

t(`가격을 수치 미분한 콜·풋 델타와 일치 (${CASES.length}개 조합)`, () => {
  for (const [S, K, dte, iv] of CASES) {
    const d = calcGreeks(S, K, dte, iv).delta;
    // 1계약의 DEX × 1e6 ÷ 100 = 1주당 델타
    near(calcDex(d, 1, 0) * 1e4, numDelta(false, S, K, dte / 365, iv), 1e-4, `콜 ${S}/${K}/${dte}/${iv}`);
    near(calcDex(d, 0, 1) * 1e4, numDelta(true,  S, K, dte / 365, iv), 1e-4, `풋 ${S}/${K}/${dte}/${iv}`);
  }
});

t('풋콜 패리티: 콜 1계약 − 풋 1계약 = 주식 100주', () => {
  for (const [S, K, dte, iv] of CASES) {
    const d = calcGreeks(S, K, dte, iv).delta;
    near((calcDex(d, 1, 0) - calcDex(d, 0, 1)) * 1e6, 100, 1e-6);
  }
});

t('범위: 콜 DEX ≥ 0, 풋 DEX ≤ 0, 1계약이 100주를 넘지 않음', () => {
  for (const [S, K, dte, iv] of CASES) {
    const d = calcGreeks(S, K, dte, iv).delta;
    const c = calcDex(d, 1, 0) * 1e6, p = calcDex(d, 0, 1) * 1e6;
    assert.ok(c >= -1e-6 && c <= 100 + 1e-6 && p <= 1e-6 && p >= -100 - 1e-6, `${c} ${p}`);
  }
});

t('회귀: SPY 735.19에서 550 풋 855계약은 0에 가까움 (예전 식은 −85,488주)', () => {
  const d = calcGreeks(735.19, 550, 0.1, 1.2).delta;
  near(calcDex(d, 0, 855) * 1e6, 0, 1);
  near(calcLevelDex(d, 0, 855) * 1e6, -85500, 20);
});

const NOW = Date.now(), DAY = 86_400_000;
const ymd = d => new Date(NOW + d * DAY).toISOString().slice(0, 10);
const occ = (date, type, k) => `ABC${date.slice(2).replaceAll('-', '')}${type}${String(Math.round(k * 1000)).padStart(8, '0')}`;
const opt = (date, type, k, iv, oi) => ({ option: occ(date, type, k), iv, open_interest: oi, volume: 0, theo: 1, delta: 0.5, gamma: 0.01 });

t('만기 합계 = 행사가 합계, 판단 탭 엔진(exposures)의 DEX와 일치', () => {
  const date = ymd(30), S = 140, rows = [];
  for (let k = 100; k <= 180; k += 5) rows.push(opt(date, 'C', k, 0.45, 100 + k), opt(date, 'P', k, 0.45, 900 - 3 * k));
  const r = aggregateByExpiry(rows, S)[0];
  near(r._strikeRows.reduce((a, s) => a + s.dex, 0), r.dex, 1e-4);
  near(r._strikeRows.reduce((a, s) => a + s.level_dex, 0), r.level_dex, 1e-4);
  // nowMs를 주지 않아 양쪽 모두 정수 dte로 계산. exposures는 $M이므로 주수로 환산
  const legs = buildLegs([{ dte: r.dte, strikes: r._strikeRows }]);
  near(exposures(S, legs).dex / S, r.dex, 1e-4);
});

t('ATM IV: 한쪽만 있으면 있는 쪽, 둘 다 있으면 평균', () => {
  const date = ymd(30);
  const iv = (c, p) => aggregateByExpiry([c && opt(date, 'C', 100, c, 1000), p && opt(date, 'P', 100, p, 1000)].filter(Boolean), 100)[0];
  assert.equal(iv(0.12, 0.14).atm_iv, 0.13);
  assert.equal(iv(0.1171, null).atm_iv, 0.1171);
  assert.equal(iv(null, 0.121).atm_iv, 0.121);      // SPX 2027-01-27: 0.0605로 저장되던 경우
  assert.equal(iv(null, 0.121).iv_skew, 0);         // 비교할 짝이 없으면 스큐는 0 (예전에는 ±2)
  near(iv(0.12, 0.14).iv_skew, (0.12 - 0.14) / 0.13, 1e-4);
});

t('levelDex: 새 필드 우선, 예전 데이터는 dex로 대신, 빈 값은 0', () => {
  assert.equal(levelDex({ level_dex: 0, dex: 5 }), 0);
  assert.equal(levelDex({ dex: -3 }), -3);
  assert.equal(levelDex({ level_dex: null, dex: 2 }), 2);
  assert.equal(levelDex({}), 0); assert.equal(levelDex(null), 0);
});

console.log(`\n결과: ${pass} 통과, ${fail} 실패`);
if (fail) process.exit(1);
