// node scripts/backtest/index-flow.test.mjs
import assert from 'node:assert/strict';
import { monthlyExpiry, opexPhase, indexRows, mergeIndexHistory, summarizeIndex, opexTable, partialT } from './index-flow.mjs';

// 월물 만기: 셋째 금요일
assert.equal(monthlyExpiry(2026, 9), '2026-10-16');
assert.equal(monthlyExpiry(2026, 10), '2026-11-20');
assert.equal(monthlyExpiry(2026, 11), '2026-12-18');
assert.equal(monthlyExpiry(2027, 0), '2027-01-15');
// 만기 기준 주 구분
assert.equal(opexPhase('2026-11-10'), 'pre');
assert.equal(opexPhase('2026-11-16'), 'opex');
assert.equal(opexPhase('2026-11-27'), 'post');
assert.equal(opexPhase('2026-11-04'), '');
assert.equal(opexPhase('2026-12-31'), '');   // 해를 넘기는 주
assert.equal(opexPhase('2027-01-08'), 'pre');

// 가짜 기록: 평일 30일, 딜러 델타가 늘면 다음날 오르게 만든다
const days = [];
for (let d = new Date(Date.UTC(2026, 9, 1)); days.length < 30; d.setUTCDate(d.getUTCDate() + 1))
  if (d.getUTCDay() % 6) days.push(d.toISOString().slice(0, 10));
const closes = [], features = [];
let px = 600, dd = 0;
const ups = days.map((_, i) => (i * 7) % 3 === 0);
days.forEach((d, i) => {
  if (i > 0) px *= ups[i - 1] ? 1.01 : 0.995;           // 전날 델타가 늘었으면 오른다
  dd += ups[i] ? 1000 : -800;
  closes.push({ symbol: 'SPY', date: d, close: String(px) });
  closes.push({ symbol: 'AAA', date: d, close: '10' });
  if (i === 12) return;                                   // 하루 비우기
  features.push({ date: d, symbol: 'SPY', dex: '1', dex_call: String(50000 + dd), dex_put: '-40000',
    oi_notional: '600000', charm1d: '2000', vanna1: '3000', atm_iv: '0.15', gex_norm: '-0.1' });
});
const rows = indexRows(features, closes);
assert.equal(rows.length, 29);
assert.ok(rows.every(r => r.symbol === 'SPY'));
// 빈 날 다음 날은 하루 변화를 계산하지 않는다
assert.equal(rows.find(r => r.date === days[13]).dd_change, null);
assert.equal(rows.find(r => r.date === days[1]).dd_change, ups[1] ? 1000 : -800);
assert.equal(rows.at(-1).next1, null);
const sum = summarizeIndex(rows);
assert.equal(sum[0].symbol, 'SPY');
assert.ok(sum[0].corr_next1 > 0.9 && sum[0].dd_up_hit_pct === 100);

// 누적: 옛 기록은 남고, 새 값이 비면 옛 값을 쓴다
const old = [{ date: '2026-09-01', symbol: 'SPY', next1: '0.5' }, { ...rows.at(-1), next1: '0.7' }];
const merged = mergeIndexHistory(old, rows);
assert.equal(merged.length, 30);
assert.equal(merged[0].date, '2026-09-01');
assert.equal(merged.at(-1).next1, 0.7);

// 만기 주 수익률
const ox = opexTable(closes);
const oct = ox.find(o => o.expiry === '2026-10-16' && o.symbol === 'SPY');
assert.ok(oct && oct.pre_week != null && oct.opex_week != null && oct.post_week != null);
assert.ok(Math.abs(oct.two_weeks - (oct.pre_week + oct.opex_week)) < 1e-3);
assert.ok(!ox.some(o => o.symbol === 'AAA'));

// 부분 t값: x2가 y를 만들면 크게
const x1 = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], x2 = [3, 1, 4, 1, 5, 9, 2, 6, 5, 3];
assert.ok(partialT(x2.map((v, i) => 2 * v + 0.01 * x1[i] + (i % 2 ? 0.1 : -0.1)), x1, x2) > 10);
console.log('index-flow 테스트 통과');
