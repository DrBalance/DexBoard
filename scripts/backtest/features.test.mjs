// features 단위 테스트 — 실행: node scripts/backtest/features.test.mjs
import { featureRows, isWeekend, collectMs, toCsvLine, COLUMNS, heatmapLevels, bsPrice } from './features.mjs';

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
  return { expiry_date: expiry, dte, atm_iv: ivBase, call_vol: 1000, put_vol: 500, strikes };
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

// 히트맵: 사이트 식(콜 델타 × 순OI, 풋도 콜 델타라 현재가 아래 풋이 크게 잡힘). 110 큰 콜(진한 녹색), 90 큰 풋(진한 빨강), 100 작은 콜
const ex = (date, dte, rows) => ({ expiry_date: date, dte, strikes: rows.map(([k, c, p]) =>
  ({ strike: k, call_oi: c, put_oi: p, avg_iv: 0.3 })) });
const h = heatmapLevels(100, [
  ex('2027-01-15', 30, [[90, 0, 5000], [100, 300, 0], [110, 30000, 0], [140, 99999, 0]]),  // 140은 ±30% 밖
  ex('2027-03-19', 90, [[115, 99999, 0]]),                                                  // 60일 넘으면 빠짐
]);
assert('현재가 칸(100)은 옅은 녹색', h.cur > 0 && h.cur < 0.5, `cur=${h.cur}`);
assert('위쪽 진한 녹색 10%', Math.abs(h.greenUp - 10) < 1e-9, `greenUp=${h.greenUp}`);
assert('아래쪽 진한 빨강 10%', Math.abs(h.redDn - 10) < 1e-9, `redDn=${h.redDn}`);
assert('아래쪽 진한 녹색·위쪽 진한 빨강은 없음', h.greenDn == null && h.redUp == null);
assert('만기 1개만 더함', h.expN === 1);

// 네모 정렬: 세 만기 모두 콜 네모가 110, 풋 네모는 두 만기가 90 (하나는 95)
const al = ['2027-01-08', '2027-01-29', '2027-02-12'].map((d, i) =>
  ex(d, 10 + 20 * i, [[i === 2 ? 95 : 90, 0, 6000], [100, 200, 200], [105, 500, 0], [110, 4000, 0]]));
const ha = heatmapLevels(100, al);
assert('만기 3개', ha.expN === 3);
assert('콜 네모 3개가 110에 정렬', ha.callAlign === 3 && Math.abs(ha.callAlignPct - 10) < 1e-9, `${ha.callAlign} ${ha.callAlignPct}`);
assert('풋 네모 2개가 90에 정렬', ha.putAlign === 2 && Math.abs(ha.putAlignPct - 10) < 1e-9, `${ha.putAlign} ${ha.putAlignPct}`);

// D·Van 줄: DEX 우세면 칸 색은 dex 부호. 위 al의 첫 만기는 콜 OI가 커서 DEX 우세
assert('DEX 우세 판정 0/1', ha.vDom === 0 || ha.vDom === 1);
assert('바나 칸 색은 −1·0·1', [-1, 0, 1].includes(ha.vType), `vType=${ha.vType}`);
assert('바나 덩어리 경계는 위·아래(빈칸 가능)', (ha.vCeil == null || ha.vCeil > 0) && (ha.vFloor == null || ha.vFloor >= 0) && ha.vMag >= 0 && ha.vMag <= 1, `${ha.vCeil} ${ha.vFloor}`);
// 바나 우세 만기: 현재가 근처에 풋·콜이 비슷해 dex 합은 작고, 바나는 커짐
const vd = heatmapLevels(100, [ex('2027-01-08', 5, [[94, 0, 3000], [96, 0, 3000], [98, 3000, 0], [102, 3000, 0], [104, 3000, 0], [106, 3000, 0]])]);
assert('바나·참 우세 만기에서도 칸 색 계산', vd.vDom != null && [-1, 0, 1].includes(vd.vType), JSON.stringify(vd));
assert('기록 행에도 바나 칸', [-1, 0, 1].includes(r.hv_type) && [0, 1].includes(r.hv_dom), `hv_type=${r.hv_type} dom=${r.hv_dom}`);
assert('빈 만기는 빈칸', heatmapLevels(100, []).cur == null);

// 베팅 금액: 블랙숄즈 값과 네모 자리 프리미엄
const bp = bsPrice(100, 100, 30, 0.3);
assert('ATM 30일 콜 값 ≈ 3.6', Math.abs(bp.call - 3.63) < 0.1, `call=${bp.call}`);
assert('풋콜 패리티', Math.abs(bp.call - bp.put - (100 - 100 * Math.exp(-0.05 * 30 / 365))) < 1e-9);
assert('전체 프리미엄 > 네모 자리 프리미엄 > 0', ha.prem > ha.callAlignPrem && ha.callAlignPrem > 0 && ha.putAlignPrem > 0, `${ha.prem} ${ha.callAlignPrem} ${ha.putAlignPrem}`);
const one = heatmapLevels(100, [ex('2027-01-15', 30, [[110, 1000, 0]])]);
const px110 = bsPrice(100, 110, 30, 0.3).call;
assert('네모 자리 프리미엄 = OI × 값 × 100', Math.abs(one.callAlignPrem - 1000 * px110 * 100 / 1e6) < 1e-9, `${one.callAlignPrem}`);
assert('기록 행 프리미엄·거래량', r.opt_prem > 0 && r.opt_vol === 3000 && r.opt_turnover > 0, `prem=${r.opt_prem} vol=${r.opt_vol} turn=${r.opt_turnover}`);
assert('CSV 열 수', toCsvLine(r).split(',').length === COLUMNS.length);

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
