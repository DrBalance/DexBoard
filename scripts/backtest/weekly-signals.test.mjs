// node scripts/backtest/weekly-signals.test.mjs
import assert from 'node:assert/strict';
import { weekKey, weeklySignals, summarize, mergeHistory } from './weekly-signals.mjs';

// 주 키: 그 주 금요일
assert.equal(weekKey('2026-12-14'), '2026-12-18'); // 월
assert.equal(weekKey('2026-12-18'), '2026-12-18'); // 금
assert.equal(weekKey('2026-12-11'), '2026-12-11');

// 가짜 기록: 5주, 종목 AAA(음감마, 플립 아래, 2주째 크게 오름)·BBB(시장 비교용)·SPY
const fridays = ['2026-11-06', '2026-11-13', '2026-11-20', '2026-11-27', '2026-12-04', '2026-12-11'];
const closes = [], features = [];
const px = { AAA: [100, 100, 112, 115, 118, 120], BBB: [50, 50, 50, 50, 50, 50], SPY: [600, 600, 600, 600, 600, 600] };
for (const sym of Object.keys(px)) fridays.forEach((d, i) => closes.push({ symbol: sym, date: d, close: String(px[sym][i]) }));
const base = { band_pct: '0.02', atm_iv: '0.5', rv5: '0.4', rv21: '0.6', front_ratio: '1.0', call_wall: '', next_expiry: '' };
fridays.forEach((d, i) => {
  features.push({ ...base, date: d, symbol: 'AAA', close: String(px.AAA[i]), gex_norm: '-0.4', position: 'below', dist_pct: '-3', flip: '130' });
  features.push({ ...base, date: d, symbol: 'BBB', close: '50', gex_norm: '0.05', position: 'above', dist_pct: '1', flip: '49' });
  features.push({ ...base, date: d, symbol: 'SPY', close: '600', gex_norm: '-0.2', position: 'below', dist_pct: '-1', flip: '610' });
});

const sig = weeklySignals(features, closes);
// 11/20 주: AAA가 +12% (주간 1σ = 2%×√5 ≈ 4.5%) → N(급등 추종)과 R3(반등 매도) 둘 다
const w = sig.filter(s => s.week === '2026-11-20' && s.symbol === 'AAA').map(s => s.rule).sort();
assert.deepEqual(w, ['N', 'R3']);
const n = sig.find(s => s.week === '2026-11-20' && s.rule === 'N');
assert.ok(n.week_move_sigma > 2);
// 다음 주 115/112 → 상승, 시장 평균(AAA·BBB 2종목)보다 위
assert.ok(n.ret1w > 0 && n.ex1w > 0);
const r3 = sig.find(s => s.week === '2026-11-20' && s.rule === 'R3');
assert.equal(r3.ret1w, -n.ret1w);
// 마지막 주는 결과가 아직 없음
const last = sig.filter(s => s.week === '2026-12-11');
assert.ok(last.every(s => s.ret1w == null));
// SPY 자신은 신호 없음, BBB는 순비율 5%라 걸러짐
assert.ok(sig.every(s => s.symbol === 'AAA'));

const sum = summarize(sig);
const row = sum.find(r => r.week === '2026-11-20' && r.rule === 'N');
assert.equal(row.signals, 1);
assert.equal(row.hit1w_pct, 100);

// 누적: 옛 기록의 지난 주는 남고, 겹치는 주는 새 값으로
const old = [
  { week: '2026-10-02', date: '2026-10-02', symbol: 'ZZZ', rule: 'R4', dir: 'long', close: '10', ret1w: '1.5' },
  { week: '2026-11-20', date: '2026-11-20', symbol: 'AAA', rule: 'N', dir: 'long', close: '1', ret1w: '-99' },
];
const merged = mergeHistory(old, sig);
assert.equal(merged[0].symbol, 'ZZZ');
assert.equal(merged[0].ret1w, 1.5);
assert.equal(merged.filter(r => r.week === '2026-11-20' && r.rule === 'N')[0].ret1w, n.ret1w);
assert.equal(merged.length, sig.length + 1);

console.log('weekly-signals 테스트 통과');
