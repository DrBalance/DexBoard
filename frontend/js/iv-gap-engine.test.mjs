// VIX 갭 스캔 테스트 — node frontend/js/iv-gap-engine.test.mjs
import { gapOf, gapScan, marketSide, relStrength, scorePicks, GAP } from './iv-gap-engine.js';

let passed = 0, failed = 0;
function assert(name, cond, info = '') {
  if (cond) { passed++; console.log('  ✓', name); }
  else { failed++; console.log('  ✗', name, info); }
}

// 2027-01-04부터 평일 36일
const days = [];
for (let d = new Date(Date.UTC(2027, 0, 4)); days.length < 36; d.setUTCDate(d.getUTCDate() + 1)) {
  const w = d.getUTCDay(); if (w && w < 6) days.push(d.toISOString().slice(0, 10));
}
let seed = 7;
const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 - 0.5; };
const vix = []; let v = 16;
for (const d of days) { vix.push({ date: d, vix: +v.toFixed(2) }); v += rnd() * 1.2; }
const dv = vix.map((x, i) => i ? x.vix - vix[i - 1].vix : 0);

// A: VIX의 1.2배로 따라가다 마지막 5일은 VIX와 상관없이 +1.5pt씩 오름 (위로 갭)
// B: 끝까지 VIX를 따라감
const mk = (k, tail) => {
  let iv = 0.30; const out = [];
  days.forEach((d, i) => {
    if (i) iv += (i >= days.length - 5 ? tail : k * dv[i] + rnd() * 0.3) / 100;
    out.push({ date: d, iv30: +iv.toFixed(4), iv_front: +iv.toFixed(4), front_dte: 10, skew: i >= days.length - 5 ? 0.05 : -0.05 });
  });
  return out;
};
const A = mk(1.2, 1.5);
const B = mk(1.2, null);
B.forEach((r, i) => { if (i >= days.length - 5) r.iv30 = +(B[i - 1].iv30 + 1.2 * dv[i] / 100 + rnd() * 0.002).toFixed(4); });

const g = gapOf(A, vix, days);
assert('A: 민감도 약 1.2, 위로 갭 z ≥ 2', g.ready && Math.abs(g.beta - 1.2) < 0.2 && g.z >= 2, JSON.stringify({ b: g.beta, z: g.z }));
const gb = gapOf(B, vix, days);
assert('B: 따라가면 |z| < 2', gb.ready && Math.abs(gb.z) < 2, `${gb.z}`);
assert('A: 스큐 콜 쪽으로', g.skewChg > 0);

const short = gapOf(A.slice(-10), vix, days);
assert('20일이 안 쌓이면 판정 안 함 (쌓인 날 수 표시)', short.ready === false && short.days === 10);

// 공급자 바뀐 날을 넘는 변화는 버림
const sw = [{ date: '2026-12-15', iv30: 0.2 }, { date: '2026-12-16', iv30: 0.5 }, { date: '2026-12-17', iv30: 0.51 }];
const sg = gapOf(sw, [{ date: '2026-12-15', vix: 15 }, { date: '2026-12-16', vix: 15 }, { date: '2026-12-17', vix: 15 }], ['2026-12-15', '2026-12-16', '2026-12-17']);
assert('12/16을 넘는 하루 변화는 안 씀', sg.pairs === 1);

assert('국면: 양감마 + IV 하락 = 상승장', marketSide(5, -0.03) === 'up');
assert('국면: 음감마 + IV 상승 = 하락장', marketSide(-5, 0.04) === 'down');
assert('국면: 엇갈리면 애매', marketSide(5, 0.04) === null && marketSide(-5, -0.02) === null);

// 가격: A는 지수보다 강함
const spy = [], ca = [];
let sp = 600, pa = 100;
days.forEach((d, i) => { if (i) { const m = rnd() * 0.01; sp *= 1 + m; pa *= 1 + 1.1 * m + (i >= days.length - 5 ? 0.008 : rnd() * 0.004); } spy.push({ date: d, close: sp }); ca.push({ date: d, close: pa }); });
const rs = relStrength(ca, spy, days[days.length - 1]);
assert('상대 강도: 베타 약 1.1, 5일 초과 +1% 넘음', rs.betaOk && Math.abs(rs.beta - 1.1) < 0.3 && rs.rs > 0.01, JSON.stringify(rs));

const up = gapScan({ ivItems: { AAA: A, BBB: B }, vix, closes: { AAA: ca, SPY: spy }, side: 'up' });
const a = up.rows.find(r => r.symbol === 'AAA');
assert('상승장 + 위로 갭 → 상승 예상, 확인 2/2', a && a.expect === 'up' && a.confirms === 2, JSON.stringify(a && { e: a.expect, c1: a.c1, c2: a.c2 }));
assert('B는 후보 아님', !up.rows.find(r => r.symbol === 'BBB'));
const dn = gapScan({ ivItems: { AAA: A }, vix, closes: { AAA: ca, SPY: spy }, side: 'down' });
assert('하락장 + 위로 갭 → 하락 예상 (확인은 안 맞음)', dn.rows[0].expect === 'down' && dn.rows[0].confirms === 0);
const mid = gapScan({ ivItems: { AAA: A }, vix, closes: { AAA: ca, SPY: spy }, side: null });
assert('애매 구간: 방향 없이 갭만', mid.rows[0].expect === null && mid.rows[0].gapDir === 'up');

// 이벤트: 가까운 만기 IV가 30일 IV보다 25% 넘게 높음
const E = A.map((r, i) => i === A.length - 1 ? { ...r, iv_front: r.iv30 * 1.4, front_dte: 6 } : r);
assert('이벤트 표시', gapOf(E, vix, days).event === true && g.event === false);

// 채점
const p0 = days[days.length - 6];
const sc = scorePicks([
  { symbol: 'AAA', dir: 'up', date: p0, close: 0 },
  { symbol: 'AAA', dir: 'down', date: p0, close: 0 },
], { AAA: ca, SPY: spy });
assert('채점: 5거래일 뒤, 상승 예상 적중·하락 예상 빗나감', sc.complete && sc.picks[0].hit === true && sc.picks[1].hit === false && sc.hitRate === 0.5, JSON.stringify(sc.picks.map(p => p.hit)));
const notYet = scorePicks([{ symbol: 'AAA', dir: 'up', date: days[days.length - 2] }], { AAA: ca, SPY: spy });
assert('5거래일이 안 지나면 채점 안 함', notYet.complete === false && notYet.done === 0);

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
