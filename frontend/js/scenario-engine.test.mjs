// scenario-engine 단위 테스트 — node frontend/js/scenario-engine.test.mjs
import {
  monthlyOpex, vixExpiry, monthCalendar, activeMonth, pendingMonth, phaseOf, monthEndScenario,
  weekEnd, weekStart, tradingDaysLeft, weeklyCard, weeklyProgress, isTradingDay, addDays,
  GATE, avgDollarVolume, pickStockExpiries, expiryGate, sessionLeftFrac, zeroDteLevels,
} from './scenario-engine.js';

let passed = 0, failed = 0;
function assert(label, cond, detail = '') {
  if (cond) { console.log(`  ✓ ${label}`); passed++; }
  else { console.error(`  ✗ ${label}${detail ? ' — ' + detail : ''}`); failed++; }
}

console.log('\n[달력] 원장님 2027 만기 달력과 같아야 함');
const expect = {
  '2026-12': ['2026-12-18', '2026-12-16', 'A'],
  '2027-01': ['2027-01-15', '2027-01-20', 'B'],
  '2027-02': ['2027-02-19', '2027-02-17', 'A'],
  '2027-03': ['2027-03-19', '2027-03-17', 'A'],
  '2027-04': ['2027-04-16', '2027-04-21', 'B'],
  '2027-05': ['2027-05-21', '2027-05-18', 'A'],   // 6/18 휴장 → 6/17의 30일 전 화요일 (CBOE 규칙. 달력 문서는 5/19)
  '2027-06': ['2027-06-17', '2027-06-16', 'A'],
  '2027-07': ['2027-07-16', '2027-07-21', 'B'],
  '2027-08': ['2027-08-20', '2027-08-18', 'A'],
  '2027-09': ['2027-09-17', '2027-09-15', 'A'],
  '2027-10': ['2027-10-15', '2027-10-20', 'B'],
  '2027-11': ['2027-11-19', '2027-11-17', 'A'],
  '2027-12': ['2027-12-17', '2027-12-22', 'B'],
};
for (const [mon, [opex, vix, type]] of Object.entries(expect)) {
  const c = monthCalendar(Number(mon.slice(0, 4)), Number(mon.slice(5)) - 1);
  assert(`${mon}: 만기 ${opex}, VIX ${vix}, 유형 ${type}`, c.opex === opex && c.vix === vix && c.type === type,
    `${c.opex} ${c.vix} ${c.type}`);
}
{
  const jan = monthCalendar(2027, 0), mar = monthCalendar(2027, 2), dec = monthCalendar(2026, 11);
  assert('1월: 만기 뒤 FOMC 1/27', jan.fomcAfter === '2027-01-27');
  assert('3월: FOMC가 만기 주에 겹침', mar.triple === true);
  assert('12월: 분기말, 만기 뒤 FOMC 없음', dec.quarterEnd && dec.fomcAfter === null);
  assert('12월: 만기 주 = 12/14 월, 기준일 12/11, 마지막 거래일 12/31', dec.weekMon === '2026-12-14' && dec.refDay === '2026-12-11' && dec.last === '2026-12-31');
  assert('6/18/2027 휴장 → 만기 6/17', monthlyOpex(2027, 5) === '2027-06-17');
}

console.log('\n[월말] 활성 달·국면');
assert('12/18 만기일까지는 12월', activeMonth('2026-12-18').month === '2026-12' && pendingMonth('2026-12-18') === null);
assert('12/19 → 메인은 1월, 12월은 만기 뒤 남은 달', activeMonth('2026-12-19').month === '2027-01' && pendingMonth('2026-12-19')?.month === '2026-12');
assert('2027-01-04 → 남은 달 없음 (12월 끝남)', pendingMonth('2027-01-04') === null && activeMonth('2027-01-04').month === '2027-01');
assert('2027-01-02 → 1월, 만기 주 전', activeMonth('2027-01-02').month === '2027-01' && phaseOf(activeMonth('2027-01-02'), '2027-01-02') === 'pre');
assert('12/16 → 만기 주', phaseOf(monthCalendar(2026, 11), '2026-12-16') === 'week');
assert('12/21 → 만기 뒤', phaseOf(monthCalendar(2026, 11), '2026-12-21') === 'post');

// 12월 가짜 종가: 만기 주 −1.5%, VIX +2.5 → 하락 신호·강, 만기 뒤 이틀째 VIX 하락
const rows = [
  { date: '2026-12-11', close: 700, vix: 15 },
  { date: '2026-12-14', close: 697, vix: 15.8 },
  { date: '2026-12-15', close: 694, vix: 16.6 },
  { date: '2026-12-16', close: 692, vix: 17.2 },
  { date: '2026-12-17', close: 689.5, vix: 17.5 },
  { date: '2026-12-18', close: 690, vix: 17.0 },
  { date: '2026-12-21', close: 694, vix: 17.4 },
  { date: '2026-12-22', close: 698, vix: 16.2 },
  { date: '2026-12-23', close: 700, vix: 15.5 },
  { date: '2026-12-24', close: 701, vix: 15.1 },
  { date: '2026-12-31', close: 705, vix: 14.5 },
];
{
  const cal = monthCalendar(2026, 11);
  const r = monthEndScenario(cal, rows, '2026-12-31');
  assert('만기 주 성적 −1.5%', Math.abs(r.score.weekRet - (-0.015)) < 1e-9, r.score.weekRet);
  assert('VIX +2.5', Math.abs(r.score.vixChg - 2.5) < 1e-9);
  assert('하락 신호 → 대체, 반등 강', r.scen === 'alt' && r.strong);
  assert('유형 A: 만기 뒤 3거래일 안 VIX 하락 → 반등 유지 (12/22)', r.aSwitch?.kept === true && r.aSwitch.date === '2026-12-22');
  assert('만기 종가 → 월말 +2.17%', Math.abs(r.score.opexToEnd - (705 / 690 - 1)) < 1e-9);
  assert('채점 완료', r.score.complete);
  const mid = monthEndScenario(cal, rows.slice(0, 3), '2026-12-15');
  assert('만기 주 화요일: 아직 −0.86%라 기본(바나 지지)', mid.scen === 'base' && Math.abs(mid.score.weekRet - (694 / 700 - 1)) < 1e-9);
  const flip = monthEndScenario(cal, rows.slice(0, 3), '2026-12-15', { flipBelow: true });
  assert('만기 주 안 플립 중립대 아래면 하락 신호', flip.scen === 'alt' && flip.byFlip);
  const noFall = rows.map(r => r.date > '2026-12-18' ? { ...r, vix: 18 } : r);
  const sw = monthEndScenario(cal, noFall, '2026-12-23');
  assert('유형 A: 3거래일 동안 VIX가 안 내려오면 반등 접음', sw.aSwitch?.kept === false && sw.aSwitch.date === '2026-12-23');
}

console.log('\n[주간]');
assert('12/21 주: 월 12/21 ~ 목 12/24 (12/25 휴장)', weekStart('2026-12-23') === '2026-12-21' && weekEnd('2026-12-21') === '2026-12-24');
assert('남은 거래일: 월요일 4일, 마감 뒤면 3일', tradingDaysLeft('2026-12-21', '2026-12-24') === 4 && tradingDaysLeft('2026-12-21', '2026-12-24', true) === 3);
{
  const NOW = Date.UTC(2026, 11, 21, 14, 35);       // 09:35 ET
  const strikes = [];
  for (let k = 680; k <= 720; k++) strikes.push({ strike: k, call_oi: k === 708 ? 60000 : 3000, put_oi: k === 692 ? 70000 : 3000, avg_iv: 0.14 });
  const t = { spot_price: 700, expiries: [
    { expiry_date: '2026-12-24', dte: 3, atm_iv: 0.14, strikes },
    { expiry_date: '2027-01-15', dte: 25, atm_iv: 0.15, strikes },
  ] };
  const m = { spot: 700, flip: 690, bandPct: 0.009, vannaGates: { matters: true, passed: 3, ivDir: -1 }, regime: { key: 'release', label: '해제' } };
  const c = weeklyCard(t, m, '2026-12-21', NOW);
  assert('범위: 14% × √(4/252) ≈ ±1.76%', Math.abs(c.sigmaPct - 0.14 * Math.sqrt(4 / 252)) < 1e-5);
  assert('위 목표 708, 아래 목표 692', c.upper?.strike === 708 && c.lower?.strike === 692, `${c.upper?.strike} ${c.lower?.strike}`);
  assert('바나 관문 통과 + IV 하락 → 기본 바나 위', c.base.kind === 'vanna' && c.base.dir === 'up');
  const wr = [
    { date: '2026-12-18', close: 700, vix: 16 },
    { date: '2026-12-21', close: 702, vix: 15.5 },
    { date: '2026-12-22', close: 708.5, vix: 14.8 },
    { date: '2026-12-23', close: 707, vix: 15.0 },
    { date: '2026-12-24', close: 706, vix: 15.2 },
  ];
  const p = weeklyProgress(c, wr);
  assert('주간: 종가 기준 위 목표 도달, 전환 없음, 완료', p.hitUp === true && !p.switchFlip && !p.switchVix && p.complete);
  const bad = weeklyProgress(c, [wr[0], { date: '2026-12-21', close: 680, vix: 18.5 }, { date: '2026-12-22', close: 679, vix: 19 }]);
  assert('주간: VIX 하루 +2.5 → 전환, 플립 아래 이틀 → 전환', bad.switchVix === '2026-12-21' && bad.switchFlip === '2026-12-22');
}
assert('휴장일 판정', !isTradingDay('2026-12-25') && isTradingDay('2026-12-24') && addDays('2026-12-31', 1) === '2027-01-01');

console.log('\n[종목] 만기 고르기·거래 기준');
{
  const ex = Object.fromEntries(['2026-12-21', '2026-12-24', '2027-01-15', '2027-01-22', '2027-02-19'].map(d => [d, {}]));
  const p = pickStockExpiries(ex, '2026-12-21');
  assert('월요일 장중: 0DTE 12/21, 주간 12/24, 월간은 1월 카드라 1/15', p.zero === '2026-12-21' && p.weekly === '2026-12-24' && p.monthly === '2027-01-15' && p.cal.month === '2027-01', JSON.stringify(p));
  const sat = pickStockExpiries(ex, '2026-12-19');
  assert('토요일: 0DTE 없음, 주간은 다음 주 12/24', sat.zero === null && sat.weekly === '2026-12-24');
  const fri = pickStockExpiries({ '2027-01-08': {}, '2027-01-15': {} }, '2027-01-08');
  assert('금요일 장중: 그날 만기는 0DTE로만, 주간 없음', fri.zero === '2027-01-08' && fri.weekly === null);
  const mon = pickStockExpiries({ '2027-01-15': {} }, '2027-01-11');
  assert('월물 주: 금요일 만기는 월간으로, 주간 없음', mon.weekly === null && mon.monthly === '2027-01-15');
}
{
  const closes = Array.from({ length: 20 }, (_, i) => ({ date: `2026-12-${String(i + 1).padStart(2, '0')}`, close: 100, volume: 1e6 }));
  assert('20일 평균 거래대금 = 1억 달러', avgDollarVolume(closes) === 1e8);
  assert('거래량이 모자라면 null', avgDollarVolume(closes.slice(0, 5)) === null);
}
{
  const NOW = Date.UTC(2026, 11, 21, 14, 35);
  const mk = (oi, vol) => { const strikes = []; for (let k = 90; k <= 110; k++) strikes.push({ strike: k, call_oi: oi, put_oi: oi, callVolume: vol, putVolume: vol, avg_iv: 0.4 }); return strikes; };
  const busy = { atm_iv: 0.4, atm_spread_pct: 0.03, strikes: mk(2000, 1500) };
  const g = expiryGate('weekly', '2026-12-24', busy, 100, 4, 5e7, NOW);
  assert('주간 통과: 범위 안 OI·스프레드·행사가 수·헤지 규모', g.pass === true, JSON.stringify(g.checks.map(c => [c.key, c.pass, c.text])));
  const thin = { atm_iv: 0.4, atm_spread_pct: 0.12, strikes: mk(100, 10) };
  const h = expiryGate('weekly', '2026-12-24', thin, 100, 4, 5e7, NOW);
  assert('주간 미달: OI·스프레드·행사가 수 모두 걸림', h.pass === false && ['oi', 'spread', 'strikes'].every(k => h.checks.find(c => c.key === k).pass === false));
  const z = expiryGate('0dte', '2026-12-21', { ...busy, strikes: mk(3000, 200) }, 100, sessionLeftFrac('2026-12-21', NOW), 5e7, NOW);
  assert('0DTE: 거래량 2만 미달이면 탈락', z.pass === false && z.checks.find(c => c.key === 'vol').pass === false);
  const noQ = expiryGate('weekly', '2026-12-24', { ...busy, atm_spread_pct: null }, 100, 4, 5e7, NOW);
  assert('호가가 없으면 스프레드는 판정하지 않음 (통과 막지 않음)', noQ.pass === true && noQ.checks.find(c => c.key === 'spread').pass === null);
  const off = expiryGate('weekly', '2026-12-24', { ...busy, atm_spread_pct: null, atm_spread_status: 'off_hours' }, 100, 4, 5e7, NOW);
  assert('정규장 밖 호가면 스프레드 판정 보류 (탈락 아님)', off.pass === true && off.checks.find(c => c.key === 'spread').pass === null && /판정 보류/.test(off.checks.find(c => c.key === 'spread').text));
  const cheap = expiryGate('weekly', '2026-12-24', { ...busy, atm_spread_pct: 0.07, atm_spread_abs: 0.04 }, 100, 4, 5e7, NOW);
  assert('비율은 7%여도 0.05달러 이하면 스프레드 통과', cheap.checks.find(c => c.key === 'spread').pass === true);
  const wide = expiryGate('weekly', '2026-12-24', { ...busy, atm_spread_pct: 0.07, atm_spread_abs: 0.20 }, 100, 4, 5e7, NOW);
  assert('7%에 0.20달러면 스프레드 탈락', wide.checks.find(c => c.key === 'spread').pass === false);
  const big = expiryGate('weekly', '2026-12-24', busy, 100, 4, g.grossUsd / 0.01, NOW);
  assert('헤지 ÷ 거래대금 1%면 통과 (기준 0.5%)', big.pass === true && /기준 0.5%/.test(big.checks.find(c => c.key === 'gex').text));
  const tiny = expiryGate('weekly', '2026-12-24', busy, 100, 4, g.grossUsd / 0.004, NOW);
  assert('헤지 ÷ 거래대금 0.4%면 탈락 대신 딜러 영향 약함', tiny.pass === true && tiny.weak === true && tiny.checks.find(c => c.key === 'gex').pass === null && /딜러 영향 약함/.test(tiny.checks.find(c => c.key === 'gex').text));
  assert('기준 이상이면 약함 아님', big.weak === false);
  assert('장 시작 5분 뒤 남은 장 비율 ≈ 0.99', Math.abs(sessionLeftFrac('2026-12-21', NOW) - (6.5 - 5 / 60) / 6.5) < 1e-9);
  const strikes = []; for (let k = 90; k <= 110; k++) strikes.push({ strike: k, call_oi: k === 102 ? 50000 : 1000, put_oi: k === 98 ? 60000 : 1000, avg_iv: 0.4 });
  const lv = zeroDteLevels({ spot_price: 100, expiries: [{ expiry_date: '2026-12-21', atm_iv: 0.4, strikes }] }, '2026-12-21', NOW);
  assert('종목 0DTE 목표 (범위 ±2.5% 안): 위 102, 아래 98', lv.upper?.strike === 102 && lv.lower?.strike === 98, `${lv.upper?.strike} ${lv.lower?.strike}`);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
