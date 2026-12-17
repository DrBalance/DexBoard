// features 단위 테스트 — 실행: node scripts/backtest/features.test.mjs
import { featureRows, isWeekend, collectMs, toCsvLine, COLUMNS, heatmapLevels } from './features.mjs';

let passed = 0, failed = 0;
function assert(label, cond, detail = '') {
  if (cond) { console.log(`  ✓ ${label}`); passed++; }
  else { console.error(`  ✗ ${label}${detail ? ' — ' + detail : ''}`); failed++; }
}

// 가짜 체인: 100 근처, 콜 OI가 위쪽(105), 풋 OI가 아래쪽(95)
function chain(dte, expiry, ivBase = 0.3) {
  const strikes = [];
  for (let k = 80; k <= 120; k += 2.5) {
    strikes.push({ strike: k, call_iv: ivBase, put_iv: ivBase, avg_iv: ivBase,
      call_oi: k >= 100 ? (k === 105 ? 9000 : 2000) : 300,
      put_oi:  k <= 100 ? (k === 95 ? 6000 : 1500) : 200 });
  }
  return { expiry_date: expiry, dte, atm_iv: ivBase, strikes };
}

const closes = [];
let px = 100;
const d0 = Date.UTC(2026, 9, 1);
for (let i = 0; i < 60; i++) {
  const d = new Date(d0 + i * 86400000);
  const wd = d.getUTCDay();
  if (wd === 0 || wd === 6) continue;
  px *= 1 + 0.01 * Math.sin(i);
  closes.push({ date: d.toISOString().slice(0, 10), close: Math.round(px * 100) / 100 });
}
const date = closes[40].date;
const sat = '2026-11-07';
const hist = {
  [date]: { symbol: 'TST', expiries: [chain(8, '2026-12-04'), chain(50, '2027-01-15')] },
  [sat]:  { symbol: 'TST', expiries: [chain(7, '2026-11-20')] },
};

console.log('features');
assert('토요일 판별', isWeekend('2026-11-07') && !isWeekend('2026-11-09'));
assert('수집 시각 17:30 ET (11월 = 22:30 UTC)', new Date(collectMs('2026-11-09')).toISOString() === '2026-11-09T22:30:00.000Z');
const rows = featureRows('TST', hist, closes);
assert('주말 행은 빠지고 평일 1행', rows.length === 1, `rows=${rows.length}`);
const r = rows[0];
assert('현재가는 종가 사용', r.close === closes[40].close);
assert('콜 벽은 105', r.call_wall === 105, `call_wall=${r.call_wall}`);
assert('풋 피크는 95', r.put_peak === 95, `put_peak=${r.put_peak}`);
assert('GEX·gross 숫자', Number.isFinite(r.gex) && r.gross > 0);
assert('순비율 범위', Math.abs(r.gex_norm) <= 1);
assert('RV21·RV5 계산', r.rv21 > 0 && r.rv5 > 0);
assert('다음 만기', r.next_expiry === '2026-12-04', `next=${r.next_expiry} date=${date}`);
assert('DEX = 콜 + 풋', Math.abs(r.dex - (r.dex_call + r.dex_put)) < 0.01, `dex=${r.dex} call=${r.dex_call} put=${r.dex_put}`);
assert('콜 델타 +, 풋 델타 −', r.dex_call > 0 && r.dex_put < 0);
assert('다음 만기 델타는 전체 안쪽', Math.abs(r.next_dex) <= Math.abs(r.dex_call) + Math.abs(r.dex_put));
assert('바나·참·미결제 규모 숫자', Number.isFinite(r.vanna1) && Number.isFinite(r.charm1d) && Number.isFinite(r.next_charm) && r.oi_notional > 0);
assert('히트맵 현재가 칸은 −1~1', r.hm_cur != null && Math.abs(r.hm_cur) <= 1 && r.hm_max > 0, `hm_cur=${r.hm_cur}`);

// 히트맵: 손으로 만든 다리 — 110에 큰 콜(진한 녹색), 90에 큰 풋(진한 빨강), 100엔 작은 콜
const T30 = 30 / 365;
const hl = [
  { K: 110, T: T30, iv: 0.3, q: 5000, oi: 5000, put: false },
  { K: 90,  T: T30, iv: 0.3, q: -5000, oi: 5000, put: true },
  { K: 100, T: T30, iv: 0.3, q: 300, oi: 300, put: false },
  { K: 115, T: 90 / 365, iv: 0.3, q: 99999, oi: 99999, put: false },   // 60일 넘는 만기는 빠짐
  { K: 140, T: T30, iv: 0.3, q: 99999, oi: 99999, put: false },        // ±30% 밖은 빠짐
];
const h = heatmapLevels(100, hl);
assert('현재가 칸(100)은 옅은 녹색', h.cur > 0 && h.cur < 0.5, `cur=${h.cur}`);
assert('위쪽 진한 녹색 10%', Math.abs(h.greenUp - 10) < 1e-9, `greenUp=${h.greenUp}`);
assert('아래쪽 진한 빨강 10%', Math.abs(h.redDn - 10) < 1e-9, `redDn=${h.redDn}`);
assert('아래쪽 진한 녹색·위쪽 진한 빨강은 없음', h.greenDn == null && h.redUp == null);
// 네모 정렬: 세 만기 모두 콜 네모가 110, 풋 네모는 두 만기가 90
const al = [];
for (const [e, T] of [['A', 10], ['B', 30], ['C', 50]]) {
  al.push({ K: 110, T: T / 365, iv: 0.3, q: 4000, oi: 4000, put: false, expiry: e });
  al.push({ K: 105, T: T / 365, iv: 0.3, q: 500, oi: 500, put: false, expiry: e });
  al.push({ K: e === 'C' ? 95 : 90, T: T / 365, iv: 0.3, q: -6000, oi: 6000, put: true, expiry: e });
}
const ha = heatmapLevels(100, al);
assert('만기 3개', ha.expN === 3);
assert('콜 네모 3개가 110에 정렬', ha.callAlign === 3 && Math.abs(ha.callAlignPct - 10) < 1e-9, `${ha.callAlign} ${ha.callAlignPct}`);
assert('풋 네모 2개가 90에 정렬', ha.putAlign === 2 && Math.abs(ha.putAlignPct - 10) < 1e-9, `${ha.putAlign} ${ha.putAlignPct}`);
assert('바나 칸 색은 −1·0·1', [-1, 0, 1].includes(ha.vType), `vType=${ha.vType}`);
assert('바나 블록 경계는 위·아래(빈칸 가능)', (ha.vCeil == null || ha.vCeil > 0) && (ha.vFloor == null || ha.vFloor >= 0) && ha.vMag >= 0 && ha.vMag <= 1, `${ha.vCeil} ${ha.vFloor}`);
assert('기록 행에도 바나 칸', [-1, 0, 1].includes(r.hv_type) && (r.hv_ceil_pct == null || r.hv_ceil_pct > 0), `hv_type=${r.hv_type} ceil=${r.hv_ceil_pct}`);
assert('빈 다리는 빈칸', heatmapLevels(100, []).cur == null);
assert('CSV 열 수', toCsvLine(r).split(',').length === COLUMNS.length);

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
