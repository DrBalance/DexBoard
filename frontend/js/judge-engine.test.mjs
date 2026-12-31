// judge-engine 단위 테스트
// 실행: node frontend/js/judge-engine.test.mjs
import {
  isUsDst, expiryCloseMs, yearsToExpiry, buildLegs, gexAt, exposures, findFlip,
  termStructure, termTrend, realizedVol, vixInfo, regime, vannaGates, charmGate,
  analyze, scanScore, makeContext, STRATEGIES, JUDGE_THRESHOLDS,
  constantMaturityIv, marketIvInfo, combineIndexChains, COMBO_SYMBOL, strikeGamma,
} from './judge-engine.js';
import { bsGreeks } from './radar-engine.js';

let passed = 0, failed = 0;
function assert(label, cond, detail = '') {
  if (cond) { console.log(`  ✓ ${label}`); passed++; }
  else { console.error(`  ✗ ${label}${detail ? ' — ' + detail : ''}`); failed++; }
}
const near = (a, b, tol) => Math.abs(a - b) <= tol;

// 2026-12-15 15:00 UTC (= 10:00 ET)
const NOW = Date.UTC(2026, 11, 15, 15, 0);

console.log('\n[시간] 서머타임·만기 시각');
assert('2026-07-17은 서머타임', isUsDst('2026-07-17'));
assert('2026-12-18은 표준시', !isUsDst('2026-12-18'));
assert('2026-03-08(둘째 일요일)부터 서머타임', isUsDst('2026-03-08') && !isUsDst('2026-03-07'));
assert('2026-11-01(첫째 일요일)부터 표준시', !isUsDst('2026-11-01') && isUsDst('2026-10-31'));
assert('12/18 만기 = 21:00 UTC', expiryCloseMs('2026-12-18') === Date.UTC(2026, 11, 18, 21));
assert('7/17 만기 = 20:00 UTC', expiryCloseMs('2026-07-17') === Date.UTC(2026, 6, 17, 20));
{
  const T = yearsToExpiry({ expiry_date: '2026-12-15' }, NOW);
  assert('당일 만기 오전 10시 → 6시간 남음', near(T * 365 * 24, 6, 1e-9), `${T * 365 * 24}h`);
  assert('dte만 있으면 dte/365', yearsToExpiry({ dte: 73 }, null) === 0.2);
}

// 대칭 체인: 콜은 위, 풋은 아래 → 딜러 롱콜(+)·숏풋(−)이라 위는 양감마, 아래는 음감마
function chain(spot, opts = {}) {
  const { callOI = 1000, putOI = 1000, iv = 0.2 } = opts;
  const strikes = [];
  for (let k = spot * 0.85; k <= spot * 1.15 + 1e-9; k += spot * 0.01) {
    const K = Math.round(k * 100) / 100;
    strikes.push({ strike: K, call_iv: iv, put_iv: iv, avg_iv: iv, call_oi: K >= spot ? callOI : 0, put_oi: K < spot ? putOI : 0 });
  }
  return strikes;
}

console.log('\n[노출] 부호와 단위');
{
  const legs = buildLegs([{ expiry_date: '2027-01-15', dte: 31, strikes: [
    { strike: 100, call_iv: 0.2, put_iv: 0.25, call_oi: 1000, put_oi: 500 },
  ] }], NOW);
  assert('콜·풋 다리 2개', legs.length === 2);
  assert('풋 다리는 put_iv 사용', legs.find(l => l.put).iv === 0.25);
  assert('딜러 풋 수량은 음수', legs.find(l => l.put).q === -500);

  // 콜만 있으면 GEX 양수, 풋만 있으면 음수
  const onlyCall = buildLegs([{ expiry_date: '2027-01-15', strikes: [{ strike: 100, call_iv: 0.2, call_oi: 1000 }] }], NOW);
  const onlyPut  = buildLegs([{ expiry_date: '2027-01-15', strikes: [{ strike: 100, put_iv: 0.2,  put_oi: 1000 }] }], NOW);
  assert('콜 OI → GEX 양수', gexAt(100, onlyCall) > 0);
  assert('풋 OI → GEX 음수', gexAt(100, onlyPut) < 0);

  // GEX 단위: q·Γ·100·S²·0.01/1e6
  const T = onlyCall[0].T;
  const g = bsGreeks(100, 100, T * 365, 0.2).gamma;
  assert('GEX = Γ·OI·100·S²·1%/1e6', near(gexAt(100, onlyCall), g * 1000 * 100 * 100 * 100 * 0.01 / 1e6, 1e-12));

  // DEX: 풋 델타 = 콜 델타 − 1 (깊은 OTM 풋은 작은 음수)
  const otmPut = buildLegs([{ expiry_date: '2026-12-25', strikes: [{ strike: 585, put_iv: 0.15, put_oi: 1000 }] }], NOW);
  const ex = exposures(600, otmPut);
  const dPut = ex.dex / (1000 * 100 * 600 / 1e6);
  assert('OTM 풋 델타는 −0.5~0 사이 (콜 델타 쓰는 버그 없음)', dPut < 0 && dPut > -0.5, `put delta=${dPut.toFixed(3)}`);

  // 바나: OTM 콜 딜러 롱 → IV 하락 때 델타 감소 → 딜러 매수(양수)
  const otmCall = buildLegs([{ expiry_date: '2027-01-15', strikes: [{ strike: 110, call_iv: 0.2, call_oi: 1000 }] }], NOW);
  assert('OTM 콜 롱 → vanna1 > 0 (IV 하락 때 딜러 매수)', exposures(100, otmCall).vanna1 > 0);
  // 참: OTM 콜 딜러 롱 → 시간 지나며 델타 감소 → 딜러 매수(양수)
  assert('OTM 콜 롱 → charm1d > 0 (시간 경과 때 딜러 매수)', exposures(100, otmCall).charm1d > 0);
  // 숏 OTM 풋 → 시간 지나며 풋 델타 0으로 → 딜러 숏풋 델타(양수) 감소 → 헤지 숏 줄임 → 매수
  const otmPutShort = buildLegs([{ expiry_date: '2027-01-15', strikes: [{ strike: 90, put_iv: 0.2, put_oi: 1000 }] }], NOW);
  assert('OTM 풋 숏 → charm1d > 0', exposures(100, otmPutShort).charm1d > 0);
}

console.log('\n[플립] 가격 이동 탐색');
{
  const legs = buildLegs([{ expiry_date: '2027-01-15', strikes: chain(100) }], NOW);
  const f = findFlip(100, legs);
  assert('대칭 체인 플립은 현재가 근처', f.side === 'found' && near(f.flip, 100, 1.5), `flip=${f.flip}`);
  assert('플립에서 GEX ≈ 0', Math.abs(gexAt(f.flip, legs)) < 1e-3 * exposures(100, legs).gross);
  const legsHeavyPut = buildLegs([{ expiry_date: '2027-01-15', strikes: chain(100, { putOI: 3000 }) }], NOW);
  const f2 = findFlip(100, legsHeavyPut);
  assert('풋이 무거우면 플립이 현재가 위로', f2.flip > f.flip, `${f2.flip} vs ${f.flip}`);
  const onlyCall = buildLegs([{ expiry_date: '2027-01-15', strikes: [{ strike: 100, call_iv: 0.2, call_oi: 1000 }] }], NOW);
  assert('콜만 있으면 allPositive', findFlip(100, onlyCall).side === 'allPositive');
}

console.log('\n[텀스트럭처] 만기가 지나면 그 감마가 빠짐');
{
  const exps = [
    { expiry_date: '2026-12-18', dte: 3, strikes: chain(100, { callOI: 0, putOI: 5000 }) },  // 풋 무거운 가까운 만기
    { expiry_date: '2027-01-15', dte: 31, strikes: chain(100, { callOI: 3000, putOI: 0 }) }, // 콜만 있는 월간
  ];
  const legs = buildLegs(exps, NOW);
  const rows = termStructure(100, legs);
  assert('행 = 지금 + 만기 2개', rows.length === 3);
  assert('지금은 음감마', rows[0].gexAfter < 0, rows[0].gexAfter.toFixed(3));
  assert('12/18 뒤에는 양감마만 남음', rows[1].gexAfter > 0, rows[1].gexAfter.toFixed(3));
  assert('1/15 뒤에는 감마 0', rows[2].gexAfter === 0);
  const tr = termTrend(rows, '2027-01-15');
  assert('추이 문구: 음감마 해소', tr.afterNext.text.startsWith('음감마 해소'), tr.afterNext.text);
  const sh = rows[1].ownShare;
  assert('가까운 만기 감마 비중 0~1', sh > 0 && sh <= 1, String(sh));
  const now = rows[0].gexAfter;
  assert('순GEX 비중 = 그 만기 GEX ÷ 지금 순GEX', Math.abs(rows[1].netShare - rows[1].gexOwn / now) < 1e-12, String(rows[1].netShare));
  assert('만기들 순GEX 비중 합 = 1 (시간 이동 없음)', Math.abs(rows[1].netShare + rows[2].netShare - 1) < 1e-9, String(rows[1].netShare + rows[2].netShare));
  assert('총감마 비중 ≥ |순GEX 비중| × |순|/총', sh >= Math.abs(rows[1].gexOwn) / exposures(100, legs).gross - 1e-12);
  assert('요약에 순GEX 비중·금액', tr.afterNext.netShare === rows[1].netShare && tr.afterNext.gexOwn === rows[1].gexOwn);
}

console.log('\n[변동성]');
{
  const closes = [100];
  for (let i = 0; i < 25; i++) closes.push(closes[closes.length - 1] * (i % 2 ? 1.01 : 0.99));
  const rv = realizedVol(closes);
  assert('±1% 교대 → 실현변동성 약 16%', near(rv, 0.01 * Math.sqrt(252), 0.01), rv?.toFixed(4));
  assert('종가 부족하면 null', realizedVol([1, 2, 3]) === null);
  const long = [100];
  for (let i = 0; i < 260; i++) long.push(long[long.length - 1] * (i % 2 ? 1.02 : 0.98));
  const rv1y = realizedVol(long, 252);
  assert('1년(252일) 실현변동성: ±2% 교대 → 약 32%', near(rv1y, 0.02 * Math.sqrt(252), 0.01), rv1y?.toFixed(4));
  assert('1년치가 안 되면 null', realizedVol(long.slice(0, 200), 252) === null);
  const v = vixInfo(18, [{ date: 'a', vix: 20 }, { date: 'b', vix: 25 }, { date: 'c', vix: 19 }]);
  assert('VIX 5일 변화 = 18/20 − 1', near(v.chg5d, -0.1, 1e-12));
  assert('5일 고점 25', v.max5 === 25);
}

console.log('\n[국면]');
{
  const base = { spot: 100, flip: 97, distPct: 0.031, bandPct: 0.01, position: 'above', gex: 50, gexSize: '강', ivMinusRv: 0.03 };
  const ctxB = { calendar: { window: 'B', opex: '2026-12-18' }, vix: { now: 15, chg5d: -0.05, max5: 16, min5: 15 } };
  const ctxA = { ...ctxB, calendar: { window: 'A', opex: '2027-01-15' } };
  assert('플립 위·양감마·VIX 하락·IV>RV·지지창 → 압축', regime(base, ctxB).key === 'compress');
  assert('같은 조건이 약세창이면 해제', regime(base, ctxA).key === 'release');
  assert('실현변동성 > IV면 압축 아님', regime({ ...base, ivMinusRv: -0.05 }, ctxB).key === 'release');
  assert('플립 아래·음감마 → 확대', regime({ ...base, distPct: -0.03, position: 'below', gex: -40 }, ctxB).key === 'expand');
  const band = regime({ ...base, distPct: 0.004, position: 'band' }, ctxB);
  assert('중립대 → 해제 + band 표시', band.key === 'release' && band.band);
  const spike = { ...ctxB, vix: { now: 20, chg5d: 0.05, max5: 26, min5: 19 } };
  assert('VIX 급등 뒤 꺾이고 플립 위 → 되돌림', regime(base, spike).key === 'revert');
  assert('VIX 급등 뒤라도 플립 아래면 되돌림 아님', regime({ ...base, distPct: -0.03, position: 'below', gex: -40 }, spike).key === 'expand');
}

console.log('\n[바나 관문·참]');
{
  const m = { vannaFlow: 30, gammaFlow: 40, vanna1: 5, skewRel: 0.15, charm1d: 12 };
  const ctx = { today: '2026-12-15', calendar: { opex: '2026-12-18', window: 'B' }, vix: { now: 15, chg5d: -0.12, max5: 17, min5: 15 } };
  const g = vannaGates(m, ctx);
  assert('관문1 통과 (VIX −12%)', g.list[0].pass === true);
  assert('관문2 통과 (30 ≥ 40×0.5)', g.list[1].pass === true);
  assert('관문3 통과 (만기까지 3일)', g.list[2].pass === true && g.list[2].daysToOpex === 3);
  assert('관문4 통과 (스큐 15%)', g.list[3].pass === true);
  assert('바나가 중요한 주', g.matters && g.passed === 4);
  assert('IV 하락 × vanna1 양수 → 딜러 매수 방향', g.flowDir === 1);
  const g2 = vannaGates({ ...m, vannaFlow: 5 }, { ...ctx, today: '2026-12-17', vix: { now: 15, chg5d: 0.01, max5: 15.2, min5: 14.9 } });
  assert('흐름 작고 만기 하루 전 → 관문 1개 이하', g2.passed <= 1 && !g2.matters, `passed=${g2.passed}`);
  const c = charmGate(m, ctx);
  assert('지지창·IV 하락·참 비율 0.3 → 참 작용', c.matters, JSON.stringify(c.checks.map(x => x.pass)));
  assert('약세창이면 참 조건 아님', !charmGate(m, { ...ctx, calendar: { window: 'A' } }).matters);
}

console.log('\n[0DTE] 당일 만기 포함, 마감된 만기 제외');
{
  // NOW = 12/15 10:00 ET → 12/15 만기는 6시간 남음, 12/14 만기는 이미 마감
  const big = chain(100, { callOI: 5000, putOI: 0 });
  const t = { symbol: 'ZD', groups: 'INDEX', spot_price: 100, expiries: [
    { expiry_date: '2026-12-14', dte: 0, atm_iv: 0.2, strikes: big },                       // 어제 만기(마감됨)
    { expiry_date: '2026-12-15', dte: 0, atm_iv: 0.2, strikes: chain(100, { putOI: 800 }) }, // 오늘 만기
    { expiry_date: '2026-12-24', dte: 9, atm_iv: 0.2, strikes: chain(100, { putOI: 800 }) },
    { expiry_date: '2027-01-15', dte: 31, atm_iv: 0.2, strikes: chain(100, { putOI: 800 }) },
  ] };
  const legs = buildLegs(t.expiries, NOW);
  assert('마감된 만기는 다리에서 빠짐', !legs.some(l => l.expiry === '2026-12-14'));
  assert('당일 만기는 다리에 들어감', legs.some(l => l.expiry === '2026-12-15'));
  const ts = termStructure(100, legs);
  assert('텀스트럭처 첫 만기 = 오늘 만기', ts[1]?.expiry === '2026-12-15');
  assert('오늘 만기 남은 날 = 0.25일(6시간)', near(ts[1].days, 0.25, 1e-6), `${ts[1]?.days}`);
  const zd = exposures(100, legs.filter(l => l.expiry === '2026-12-15'));
  const w1 = exposures(100, legs.filter(l => l.expiry === '2026-12-24'));
  assert('같은 OI면 당일 만기 감마가 9일물보다 큼', Math.abs(zd.gex) > Math.abs(w1.gex));
  const ctx = makeContext({ nowMs: NOW, today: '2026-12-15', vixNow: 15, vixHist: [] });
  const m = analyze(t, ctx, { withTerm: false });
  const mNo = analyze({ ...t, expiries: t.expiries.filter(e => e.expiry_date !== '2026-12-14') }, ctx, { withTerm: false });
  assert('마감된 만기는 콜월·감마에 영향 없음', m.callWall === mNo.callWall && near(m.gex, mNo.gex, 1e-12));
}

console.log('\n[analyze·스캔] 통합');
{
  const t = { symbol: 'TEST', groups: 'INDEX', spot_price: 100, expiries: [
    { expiry_date: '2026-12-24', dte: 9, atm_iv: 0.2, strikes: chain(100, { putOI: 800 }) },
    { expiry_date: '2027-01-15', dte: 31, atm_iv: 0.2, strikes: chain(100, { putOI: 800 }) },
  ] };
  const closes = Array.from({ length: 30 }, (_, i) => 100 * (1 + 0.003 * Math.sin(i)));
  const ctx = { ...makeContext({ nowMs: NOW, today: '2026-12-15', vixNow: 15, vixHist: [{ date: 'x', vix: 16 }] }), closes };
  const m = analyze(t, ctx, { withTerm: true });
  assert('analyze 결과 있음', m && m.symbol === 'TEST');
  assert('긴 종가가 없으면 1년 실현변동성 비움', m.rv1y === null && m.ivMinusRv1y === null && m.rv != null);
  const longC = Array.from({ length: 253 }, (_, i) => 100 * (1 + 0.01 * (i % 2)));
  const m1y = analyze(t, { ...ctx, closesLong: longC }, { withTerm: false });
  assert('closesLong으로 1년 실현변동성·IV − 1년 실현', m1y.rv1y > 0 && near(m1y.ivMinusRv1y, m1y.atmIv - m1y.rv1y, 1e-12) && near(m1y.rv, m.rv, 1e-12));
  assert('기준 만기 = 30일에 가까운 1/15', m.refExpiry === '2027-01-15');
  assert('중립대 = 하루 1σ (20%/√252 ≈ 1.26%)', near(m.bandPct, 0.2 / Math.sqrt(252), 1e-9));
  assert('콜월은 현재가 위', m.callWall > 100);
  assert('풋 OI 피크는 현재가 아래', m.putPeak < 100);
  assert('텀스트럭처 3행', m.term.length === 3);
  assert('가격별 GEX 프로필 33점', m.profile.length === 33);
  assert('국면 라벨 있음', ['압축', '해제', '확대', '되돌림'].includes(m.regime.label));
  for (const k of Object.keys(STRATEGIES)) {
    const s = scanScore(m, STRATEGIES[k].key, k);
    assert(`스캔 점수 숫자 (${STRATEGIES[k].key})`, Number.isFinite(s.score));
  }
  // 범위 전략: 양감마·플립 위 종목만 맞음
  const fitUp = scanScore({ ...m, gexNorm: 0.4, distBands: 2.5, position: 'above' }, 'range', 'compress');
  const fitDn = scanScore({ ...m, gexNorm: -0.4, distBands: -2.5, position: 'below' }, 'range', 'compress');
  assert('범위 전략: 양감마 플립 위 → fit', fitUp.fit);
  assert('범위 전략: 음감마 플립 아래 → 제외', !fitDn.fit);
  assert('지수 압축 + 종목 음감마 플립 아래 → 충돌', fitDn.conflict);
  const tr1 = scanScore({ ...m, gexNorm: -0.5, distBands: -3, position: 'below' }, 'trend', 'expand');
  const tr2 = scanScore({ ...m, gexNorm: -0.2, distBands: -1.5, position: 'below' }, 'trend', 'expand');
  assert('추세 전략: 더 깊은 음감마가 앞', tr1.score > tr2.score);
}


console.log('\n[SPY 상수 만기 IV]');
{
  // 20일 16%, 40일 20% → 30일 = √((0.16²·20 + 0.20²·40)/2 / 30)
  const pts = [{ dte: 2, atm_iv: 0.40 }, { dte: 20, atm_iv: 0.16 }, { dte: 40, atm_iv: 0.20 }, { dte: 85, atm_iv: 0.21 }];
  const want30 = Math.sqrt(((0.16 ** 2 * 20) + (0.20 ** 2 * 40)) / 2 / 30);
  assert('30일 = 총분산 보간', near(constantMaturityIv(pts, 30), want30, 1e-12), constantMaturityIv(pts, 30)?.toFixed(4));
  assert('7일 미만 만기(2일)는 보간에서 뺌', near(constantMaturityIv(pts, 15), 0.16, 1e-12));
  assert('90일: 마지막 만기 85일 → 그 값', constantMaturityIv(pts, 90) === 0.21);
  assert('90일: 마지막 만기가 60일이면 null', constantMaturityIv(pts.slice(0, 3).concat([{ dte: 60, atm_iv: 0.2 }]), 90) === null);

  const days = n => Array.from({ length: n }, (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`);
  // 스크리너 이력만 있을 때: 30일 방향은 스크리너, 기간구조는 dex 지금 값
  const scrHist = days(6).map((date, i) => ({ date, iv30: 0.15 + i * 0.002 }));   // 0.150 → 0.160
  const a = marketIvInfo({ termNow: { date: '2026-12-15', iv30: 0.17, iv90: 0.16 }, termHist: [], scrNow30: 0.165, scrHist, today: '2026-12-15', since: null });
  assert('dex 이력 없으면 30일 방향은 스크리너', a.src30 === 'screener' && a.now === 0.165);
  assert('5일 변화 = 지금 ÷ 5개 전 − 1', near(a.chg5d, 0.165 / 0.152 - 1, 1e-12), a.chg5d?.toFixed(4));
  assert('기간구조 30/90 > 1 → 역전', a.inverted === true && near(a.ratio, 0.17 / 0.16, 1e-12));
  const b = marketIvInfo({ scrNow30: 0.16, scrHist, today: '2026-12-15', since: null });
  assert('오늘 수집 전이면 마지막 이력(=지금 값)은 뺌', b.histDays === 5, `histDays=${b.histDays}`);

  // 90일 이력 20일: 고점 근처까지 올랐다가 6% 넘게 내려옴 → 꺾임
  const termHist = days(20).map((date, i) => ({ date, iv30: 0.16, iv90: i < 16 ? 0.15 + i * 0.002 : 0.18 }));
  const c = marketIvInfo({ termNow: { date: '2026-12-15', iv30: 0.15, iv90: 0.168 }, termHist, today: '2026-12-15', since: null });
  assert('dex 이력 5일 이상이면 30일 방향도 dex', c.src30 === 'dex');
  assert('90일 IV가 최근 범위 고점에서 꺾임', c.highTurn === true && c.highTurnBy === '90일', `pos=${c.rangePos}`);

  // 판단 로직: SPY IV가 있으면 VIX 대신 씀
  const base = { spot: 100, flip: 97, distPct: 0.031, bandPct: 0.01, position: 'above', gex: 50, gexSize: '강', ivMinusRv: 0.03 };
  const cal = { window: 'B', opex: '2026-12-18' };
  const vixUp = { now: 18, chg5d: 0.08, max5: 18, min5: 16 };
  const calmIv = { source: 'SPY', now: 0.15, chg5d: -0.04, max5: 0.156, min5: 0.15, ratio: 0.9, inverted: false };
  assert('VIX가 올라도 SPY IV가 조용하면 압축', regime(base, { calendar: cal, vix: vixUp, iv: calmIv, ivTerm: calmIv }).key === 'compress');
  assert('SPY IV가 없으면 VIX로 대신 → 해제', regime(base, { calendar: cal, vix: vixUp }).key === 'release');
  const ctx = makeContext({ nowMs: NOW, today: '2026-12-15', vixNow: 15, vixHist: [], ivTerm: { ...calmIv, chg5d: null } });
  assert('5일 변화가 없으면 ctx.iv는 비우고 VIX로 대신', ctx.iv === null && ctx.ivTerm.ratio === 0.9);
  const g = vannaGates({ vannaFlow: 1, gammaFlow: 40, vanna1: 5, skewRel: 0 },
    { today: '2026-12-08', calendar: { opex: '2026-12-18', window: 'B' }, iv: { ...calmIv, chg5d: 0.01, ratio: 1.05, inverted: true } });
  assert('기간구조 역전이면 관문1 통과', g.list[0].pass === true && /역전/.test(g.list[0].why), g.list[0].why);
}


console.log('\n[IV 이력 시작일]');
{
  const old = ['2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12', '2026-12-15'].map(date => ({ date, iv30: 0.15 }));
  const a = marketIvInfo({ scrNow30: 0.203, scrHist: [...old, { date: '2026-12-16', iv30: 0.203 }], today: '2026-12-16' });
  assert('공급자 교체 전 이력은 비교에서 뺌 → 5일 변화 없음', a.chg5d === null && a.histDays === 0, `chg5d=${a.chg5d}`);
  const b = marketIvInfo({ scrNow30: 0.203, scrHist: old, today: '2026-12-16', since: null });
  assert('시작일을 끄면 예전처럼 비교', near(b.chg5d, 0.203 / 0.15 - 1, 1e-12));
}

console.log('\n[SPX + SPY 합치기]');
{
  const exp = (date, strikes, atm) => ({ expiry_date: date, dte: 10, expiry_type: 'weekly', atm_iv: atm, strikes });
  const spxStrikes = [6800, 6900, 7000, 7100, 7200].map(K => ({ strike: K, call_oi: 500 + K / 100, put_oi: 900 - K / 20, call_iv: 0.18, put_iv: 0.22 }));
  const spx = { ratio: 10, date: '2026-12-16', spx_spot: 7000, expiries: [exp('2026-12-24', spxStrikes, 0.2)] };
  const spyEmpty = { symbol: 'SPY', spot_price: 700, expiries: [] };
  const c = combineIndexChains(spyEmpty, spx);
  assert('합친 종목 이름과 지수 그룹', c.symbol === COMBO_SYMBOL && c.groups === 'INDEX' && c.spot_price === 700);
  assert('행사가 ÷ 비율, OI × 비율', c.expiries[0].strikes[2].strike === 700 && near(c.expiries[0].strikes[2].call_oi, 570 * 10, 1e-9));
  // 단위를 바꿔도 달러 노출이 같아야 함
  const a = exposures(7000, buildLegs(spx.expiries, NOW));
  const b = exposures(700, buildLegs(c.expiries, NOW));
  assert('GEX 보존', near(a.gex, b.gex, Math.abs(a.gex) * 1e-9), `${a.gex} vs ${b.gex}`);
  assert('DEX 보존', near(a.dex, b.dex, Math.abs(a.dex) * 1e-9), `${a.dex} vs ${b.dex}`);
  assert('참 보존', near(a.charm1d, b.charm1d, Math.abs(a.charm1d) * 1e-6 + 1e-12), `${a.charm1d} vs ${b.charm1d}`);
  const fa = findFlip(7000, buildLegs(spx.expiries, NOW)), fb = findFlip(700, buildLegs(c.expiries, NOW));
  assert('플립도 비율만큼', (fa.flip == null && fb.flip == null) || near(fa.flip / 10, fb.flip, 0.05), `${fa.flip} vs ${fb.flip}`);

  // 같은 만기·행사가는 OI 합치고 IV는 OI 가중, ATM IV는 SPY 우선
  const spy = { symbol: 'SPY', spot_price: 700, expiries: [exp('2026-12-24', [{ strike: 700, call_oi: 1000, put_oi: 0, call_iv: 0.10, put_iv: null }], 0.15)] };
  const spx2 = { ratio: 10, expiries: [exp('2026-12-24', [{ strike: 7000, call_oi: 100, put_oi: 0, call_iv: 0.20, put_iv: null }], 0.25)] };
  const m = combineIndexChains(spy, spx2);
  const s700 = m.expiries[0].strikes[0];
  assert('OI 합산 1000 + 100×10', s700.call_oi === 2000);
  assert('IV는 OI 가중 평균', near(s700.call_iv, 0.15, 1e-12), `${s700.call_iv}`);
  assert('만기 ATM IV는 SPY 값', m.expiries[0].atm_iv === 0.15);
  assert('SPX 비중 50%', near(m.combo.spxOiShare, 0.5, 1e-12));
  // 비율이 이상하거나 SPX가 없으면 합치지 않음
  assert('비율 이상 → null', combineIndexChains(spy, { ratio: 5, expiries: spx2.expiries }) === null);
  assert('SPX 없음 → null', combineIndexChains(spy, null) === null);
  // analyze가 합친 종목을 지수로 다룸
  const ctx = makeContext({ nowMs: NOW, today: '2026-12-15', vixNow: 17, vixHist: [] });
  const am = analyze(c, { ...ctx, closes: [] });
  assert('합친 종목 analyze 가능', am && am.groups.includes('INDEX') && am.spot === 700);
}


console.log('\n[행사가별 감마] strikeGamma');
{
  const exps = [
    { expiry_date: '2026-12-18', strikes: [
      { strike: 95,  call_oi: 0,    put_oi: 2000, put_iv: 0.25 },
      { strike: 100, call_oi: 1000, put_oi: 500,  call_iv: 0.2, put_iv: 0.22 },
      { strike: 105, call_oi: 1500, put_oi: 0,    call_iv: 0.18 },
    ] },
    { expiry_date: '2027-01-15', strikes: [
      { strike: 100, call_oi: 800, put_oi: 800, call_iv: 0.2, put_iv: 0.2 },
    ] },
  ];
  const legs = buildLegs(exps, NOW);
  const rows = strikeGamma(100, legs);
  assert('행사가 3개, 오름차순', rows.length === 3 && rows[0].strike === 95 && rows[2].strike === 105);
  const sum = rows.reduce((a, r) => a + r.net, 0);
  assert('순감마 합 = exposures GEX', near(sum, exposures(100, legs).gex, 1e-9), `${sum} vs ${exposures(100, legs).gex}`);
  assert('콜 몫 ≥ 0, 풋 몫 ≤ 0', rows.every(r => r.call >= 0 && r.put <= 0));
  assert('net = call + put', rows.every(r => near(r.net, r.call + r.put, 1e-12)));
  const only = strikeGamma(100, legs, { expiries: new Set(['2027-01-15']) });
  assert('만기 거르기: 1/15만 → 100 하나', only.length === 1 && only[0].strike === 100);
  assert('같은 OI·IV 콜풋은 상쇄', near(only[0].net, 0, 1e-12));
  assert('빈 만기 집합 → 빈 배열', strikeGamma(100, legs, { expiries: new Set() }).length === 0);
}

console.log(`\n결과: ${passed} 통과, ${failed} 실패`);
if (failed) process.exit(1);
