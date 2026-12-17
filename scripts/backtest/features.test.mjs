// features 단위 테스트 — 실행: node scripts/backtest/features.test.mjs
import { featureRows, isWeekend, collectMs, toCsvLine, COLUMNS } from './features.mjs';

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
assert('CSV 열 수', toCsvLine(r).split(',').length === COLUMNS.length);

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
