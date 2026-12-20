// ============================================
// scenario-engine.js — 마켓 탭 주간·월말 베팅 시나리오 (순수 계산)
//
// 주간 (2026-12-19 원장님 확인)
//   · 월요일 09:35 ET에 고정, 그 주 마지막 거래일 종가로 채점
//   · 범위: 그 주 만기 ATM IV × √(남은 거래일/252)
//   · 목표: 범위 안 |바나 × 딜러 수량| 최대 행사가 위·아래 (그 주 금요일까지 만기만)
//   · 피닝: 범위 안 양감마 최대 행사가
//   · 기본: 바나 관문 2개 이상이면 바나 목표, 압축 국면이면 피닝, 그 밖은 국면 전략
//   · 전환: 종가가 플립 중립대 밖 반대쪽에서 이틀, 또는 VIX가 하루 2포인트 넘게 시나리오 반대로
//
// 월말 (VIX 만기가 어디 오느냐로 두 유형. 2017-01~2026-11 월물 만기 119번)
//   만기 주 = 전주 금요일 종가 → 만기 전날 목요일 종가
//   기본 입장: 하락 신호가 없으면 만기 주는 바나가 지지하는 구간
//   하락 신호: 만기 주 종가가 전주 금요일보다 1% 넘게 낮고 그사이 VIX가 오름 (또는 종가가 플립 중립대 아래)
//   유형 A (VIX 만기가 만기 주 수요일): 수요일까지 지지, 목·금은 약한 날.
//      하락 신호 → 대체: 만기 종가 매수 → 월말 (28/35 반등, 1% 넘게 빠지면 15/17 평균 +2.91%)
//      전환: 만기 뒤 3거래일 안에 VIX가 만기일 종가 아래로 안 내려오면 반등 시나리오를 접음
//   유형 B (VIX 만기가 만기 다음 주 수요일): 만기 주 지지가 더 뚜렷 (25/41 상승)
//      만기 다음 날 ~ VIX 만기 = 약세창, 그 뒤 바나·참 재구축
//      하락 신호여도 만기 종가 매수 없음 (8/16, 평균 0%; 만기 뒤 FOMC면 3/8). VIX 만기 뒤 VIX 하락 확인 뒤 진입
//   표시: 만기 주 −2% 넘게 빠짐 또는 VIX +2pt 넘음 = 반등 강, FOMC가 만기 주에 겹치면 거친 주, 분기말 JPM 칼라
// ============================================
import { buildLegs } from './judge-engine.js';
import { bsGreeks } from './radar-engine.js';

export const SCN = {
  declinePct: -0.01,    // 하락 신호: 만기 주 −1%
  strongPct:  -0.02,    // 반등 강: −2%
  strongVix:  2,        // 반등 강: VIX +2pt
  switchDays: 3,        // 만기 뒤 3거래일
  vixDayPts:  2,        // 주간 전환: VIX 하루 2pt
  flipDays:   2,        // 주간 전환: 플립 중립대 밖 이틀
};

// NYSE 휴장일 (미 동부 날짜)
export const HOLIDAYS = new Set([
  '2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25', '2026-06-19', '2026-07-03',
  '2026-09-07', '2026-11-26', '2026-12-25',
  '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31', '2027-06-18', '2027-07-05',
  '2027-09-06', '2027-11-25', '2027-12-24',
  '2028-01-17', '2028-02-21', '2028-04-14', '2028-05-29', '2028-06-19', '2028-07-04',
  '2028-09-04', '2028-11-23', '2028-12-25',
]);

// FOMC 결정일 (연준 일정. 2027년 10월 회의는 정책 결정 없음)
export const FOMC = [
  '2026-12-09', '2027-01-27', '2027-03-17', '2027-04-28', '2027-06-09', '2027-07-28',
  '2027-09-15', '2027-11-17', '2028-01-26',
];

// ─── 날짜 (UTC 정오 기준 문자열 연산) ────────────────────────────
const D = s => new Date(s + 'T12:00:00Z');
const fmt = d => d.toISOString().slice(0, 10);
export const addDays = (s, n) => fmt(new Date(D(s).getTime() + n * 86400000));
const dow = s => D(s).getUTCDay();
export const isTradingDay = s => dow(s) >= 1 && dow(s) <= 5 && !HOLIDAYS.has(s);
export function prevTradingDay(s) { let d = addDays(s, -1); while (!isTradingDay(d)) d = addDays(d, -1); return d; }
export function nextTradingDay(s) { let d = addDays(s, 1); while (!isTradingDay(d)) d = addDays(d, 1); return d; }
const ymd = (y, m0, d) => fmt(new Date(Date.UTC(y, m0, d, 12)));

function thirdFriday(y, m0) {
  let c = 0;
  for (let d = 1; d <= 31; d++) {
    const s = ymd(y, m0, d);
    if (Number(s.slice(5, 7)) !== m0 + 1) break;
    if (dow(s) === 5 && ++c === 3) return s;
  }
  return null;
}
// 월물 만기: 셋째 금요일, 휴장이면 그 전 거래일
export function monthlyOpex(y, m0) {
  const f = thirdFriday(y, m0);
  return isTradingDay(f) ? f : prevTradingDay(f);
}
// VIX 만기: 다음 달 셋째 금요일(휴장이면 그 전 거래일)의 30일 전 수요일, 휴장이면 그 전 거래일
export function vixExpiry(y, m0) {
  const ny = m0 === 11 ? y + 1 : y, nm = (m0 + 1) % 12;
  const f = thirdFriday(ny, nm);
  const base = isTradingDay(f) ? f : prevTradingDay(f);
  const w = addDays(base, -30);
  return isTradingDay(w) ? w : prevTradingDay(w);
}
export function lastTradingDay(y, m0) {
  let d = ymd(y, m0 + 1, 0);   // 그달 마지막 날
  while (!isTradingDay(d)) d = addDays(d, -1);
  return d;
}
const mondayOf = s => addDays(s, -((dow(s) + 6) % 7));
const fridayOf = s => addDays(mondayOf(s), 4);

// 그달 월말 달력
export function monthCalendar(y, m0) {
  const opex = monthlyOpex(y, m0);
  const vix = vixExpiry(y, m0);
  const weekMon = mondayOf(opex);
  const last = lastTradingDay(y, m0);
  const type = vix <= opex ? 'A' : 'B';
  const fomcIn = FOMC.filter(f => f.slice(0, 7) === opex.slice(0, 7));
  const fomcAfter = FOMC.find(f => f > opex && f <= last) ?? null;
  const triple = FOMC.some(f => f >= weekMon && f <= opex);
  return {
    month: opex.slice(0, 7), opex, vix, type, weekMon, last, refDay: prevTradingDay(weekMon),
    thuBefore: prevTradingDay(opex), fomcIn, fomcAfter, triple, quarterEnd: [2, 5, 8, 11].includes(m0),
  };
}

// 오늘 기준으로 볼 달 (메인 카드): 그달 월물 만기일까지는 그달, 만기 다음 날부터는 다음 달
//   (2026-12-20 원장님 확인: 만기가 지나면 월말 카드는 다음 달 전략을 보여 준다)
export function activeMonth(today) {
  const y = Number(today.slice(0, 4)), m0 = Number(today.slice(5, 7)) - 1;
  const cur = monthCalendar(y, m0);
  if (today > cur.opex) return monthCalendar(m0 === 11 ? y + 1 : y, (m0 + 1) % 12);
  return cur;
}

// 만기는 지났지만 월말이 아직 안 끝난 달 (한 줄 결과로 남긴다). 없으면 null
export function pendingMonth(today) {
  const y = Number(today.slice(0, 4)), m0 = Number(today.slice(5, 7)) - 1;
  const cur = monthCalendar(y, m0);
  return today > cur.opex && today <= cur.last ? cur : null;
}

export function phaseOf(cal, today) {
  if (today < cal.weekMon) return 'pre';
  if (today < cal.opex) return 'week';
  if (today === cal.opex) return 'opex';
  if (today <= cal.last) return 'post';
  return 'done';
}

// rows: [{date, close, vix}] 오름차순
const rowOn = (rows, d) => (rows ?? []).find(r => r.date === d) ?? null;
const rowAtOrBefore = (rows, d) => { let r = null; for (const x of rows ?? []) { if (x.date <= d) r = x; else break; } return r; };
const tradingDaysAfter = (rows, d, n) => (rows ?? []).filter(r => r.date > d).slice(0, n);

// 월말 시나리오 판정
//   rows: 일별 종가, flipBelow: 지금 종가가 플립 중립대 아래인지 (만기 주 안에서만 씀)
export function monthEndScenario(cal, rows, today, { flipBelow = false } = {}) {
  const phase = phaseOf(cal, today);
  const ref = rowOn(rows, cal.refDay) ?? rowAtOrBefore(rows, cal.refDay);
  // 만기 주 성적: 목요일 종가까지 (아직 목요일 전이면 가장 최근 종가)
  const endDay = today >= cal.thuBefore ? cal.thuBefore : today;
  const end = phase === 'pre' ? null : rowAtOrBefore(rows, endDay);
  const inWeek = end && end.date >= cal.weekMon;
  const weekRet = ref && inWeek ? end.close / ref.close - 1 : null;
  const vixChg = ref?.vix > 0 && inWeek && end.vix > 0 ? end.vix - ref.vix : null;
  const byPrice = weekRet != null && vixChg != null && weekRet <= SCN.declinePct && vixChg > 0;
  const byFlip = phase === 'week' && flipBelow;
  const decline = byPrice || byFlip;
  const strong = (weekRet != null && weekRet <= SCN.strongPct) || (vixChg != null && vixChg >= SCN.strongVix);

  const opexRow = rowOn(rows, cal.opex);
  const after = opexRow ? tradingDaysAfter(rows, cal.opex, SCN.switchDays) : [];
  // 유형 A 전환: 만기 뒤 3거래일 안에 VIX가 만기일 종가 아래로 내려왔는가
  let aSwitch = null;
  if (cal.type === 'A' && opexRow?.vix > 0) {
    const fell = after.find(r => r.vix > 0 && r.vix < opexRow.vix);
    aSwitch = fell ? { kept: true, date: fell.date } : (after.length >= SCN.switchDays ? { kept: false, date: after[after.length - 1].date } : null);
  }
  // 유형 B 진입: VIX 만기 뒤 VIX 종가가 VIX 만기일 종가보다 낮아진 첫날
  let bEntry = null;
  if (cal.type === 'B') {
    const vRow = rowOn(rows, cal.vix);
    const fell = vRow?.vix > 0 ? (rows ?? []).find(r => r.date > cal.vix && r.date <= cal.last && r.vix > 0 && r.vix < vRow.vix) : null;
    if (fell) bEntry = { date: fell.date, close: fell.close };
  }

  const scen = decline ? 'alt' : 'base';
  const lastRow = rowAtOrBefore(rows, cal.last);
  const toEnd = (from) => (from?.close > 0 && lastRow && lastRow.date > from.date) ? lastRow.close / from.close - 1 : null;
  const score = {
    weekRet, vixChg, decline, strong,
    opexToEnd: toEnd(opexRow),
    first3: opexRow && after.length ? after[after.length - 1].close / opexRow.close - 1 : null,
    bEntryToEnd: bEntry ? toEnd(rowOn(rows, bEntry.date)) : null,
    complete: today > cal.last || (lastRow?.date === cal.last && today === cal.last),
  };
  return { cal, phase, scen, decline, byPrice, byFlip, strong, aSwitch, bEntry, score, ref, end };
}

// ─── 주간 ────────────────────────────────────────────────────────
// 이번 주 마지막 거래일
export function weekEnd(today) {
  let d = fridayOf(today);
  while (!isTradingDay(d)) d = addDays(d, -1);
  return d;
}
export function weekStart(today) {
  let d = mondayOf(today);
  while (!isTradingDay(d)) d = addDays(d, 1);
  return d;
}
// 남은 거래일 (오늘 포함, 장 마감 뒤면 빼고)
export function tradingDaysLeft(today, end, afterClose = false) {
  let n = 0;
  for (let d = today; d <= end; d = addDays(d, 1)) if (isTradingDay(d)) n++;
  return Math.max(afterClose && isTradingDay(today) ? n - 1 : n, 0);
}

// 행사가별 흐름 (그 주 만기까지)
//   vannaM: IV 1pt 하락 때 딜러 매수 ($M), gexM: 1% 오를 때 딜러 헤지 ($M, 양수 = 양감마)
export function weeklyFlows(expiries, spot, nowMs, endDate) {
  const exps = (expiries ?? []).filter(e => e.expiry_date && e.expiry_date <= endDate);
  const legs = buildLegs(exps, nowMs);
  const map = new Map();
  for (const l of legs) {
    const g = bsGreeks(spot, l.K, Math.max(l.T, 1 / (365 * 24 * 4)) * 365, l.iv);
    const r = map.get(l.K) ?? { strike: l.K, vannaM: 0, gexM: 0, oi: 0 };
    r.vannaM += l.q * 100 * g.vannaHolder * 0.01 * spot / 1e6;
    r.gexM   += l.q * 100 * g.gamma * spot * spot * 0.01 / 1e6;
    r.oi     += l.oi;
    map.set(l.K, r);
  }
  return [...map.values()].sort((a, b) => a.strike - b.strike);
}

function _atmIvFor(expiries, endDate, spot) {
  const cand = (expiries ?? []).filter(e => e.expiry_date && e.expiry_date <= endDate);
  const e = cand.sort((a, b) => (b.expiry_date ?? '').localeCompare(a.expiry_date ?? ''))[0];
  if (!e) return null;
  if (e.atm_iv > 0) return e.atm_iv;
  let best = null;
  for (const s of e.strikes ?? []) {
    const iv = s.avg_iv ?? s.call_iv ?? s.put_iv;
    if (iv > 0 && (!best || Math.abs(s.strike - spot) < Math.abs(best.strike - spot))) best = { strike: s.strike, iv };
  }
  return best?.iv ?? null;
}

// m: judge-engine analyze() 결과 (지수), t: 지수 ticker (expiries 포함, SPY 단위)
export function weeklyCard(t, m, today, nowMs, { afterClose = false } = {}) {
  const S = m?.spot ?? t?.spot_price;
  if (!(S > 0) || !t?.expiries?.length) return null;
  const end = weekEnd(today);
  const n = tradingDaysLeft(today, end, afterClose);
  const iv = _atmIvFor(t.expiries, end, S);
  if (!(iv > 0) || n < 1) return null;
  const sigmaPct = iv * Math.sqrt(n / 252);
  const lo = S * (1 - sigmaPct), hi = S * (1 + sigmaPct);
  const rows = weeklyFlows(t.expiries, S, nowMs, end).filter(r => r.strike >= lo && r.strike <= hi);
  const maxAbs = arr => arr.reduce((b, r) => (!b || Math.abs(r.vannaM) > Math.abs(b.vannaM) ? r : b), null);
  const up = maxAbs(rows.filter(r => r.strike > S));
  const dn = maxAbs(rows.filter(r => r.strike < S));
  let pin = null;
  for (const r of rows) if (r.gexM > 0 && (!pin || r.gexM > pin.gexM)) pin = r;

  const gates = m?.vannaGates;
  const reg = m?.regime?.key ?? null;
  let base;
  if (gates?.matters) {
    const dir = gates.ivDir < 0 ? 'up' : gates.ivDir > 0 ? 'down' : null;
    base = { kind: 'vanna', dir, why: `바나 관문 ${gates.passed}/4 통과${dir ? ` · IV ${dir === 'up' ? '하락' : '상승'} 중` : ' · IV 방향 아직 없음 (VIX 방향을 보고 고름)'}` };
  } else if (reg === 'compress') {
    base = { kind: 'pin', dir: null, why: '압축 국면: 범위 안 되돌림, 피닝 쪽' };
  } else {
    base = { kind: 'regime', dir: reg === 'expand' ? 'down' : reg === 'revert' ? 'up' : null,
      why: `${m?.regime?.label ?? '국면'} 국면 · 바나 관문 ${gates?.passed ?? 0}/4` };
  }
  const tgt = r => r ? { strike: r.strike, vannaM: +r.vannaM.toFixed(1) } : null;
  return {
    week: weekStart(today), end, fixedDay: today, spot0: +S.toFixed(2), atmIv: +iv.toFixed(4), days: n,
    sigmaPct: +sigmaPct.toFixed(5), band: { lo: +lo.toFixed(2), hi: +hi.toFixed(2) },
    upper: tgt(up), lower: tgt(dn), pin: pin ? { strike: pin.strike, gexM: +pin.gexM.toFixed(1) } : null,
    base, regime: reg, gatesPassed: gates?.passed ?? null,
    flip: m?.flip ?? null, bandPct: m?.bandPct ?? null,
  };
}

// 주간 진행 판정: rows 일별 종가, card 고정 카드
export function weeklyProgress(card, rows) {
  if (!card) return null;
  const wk = (rows ?? []).filter(r => r.date >= card.week && r.date <= card.end);
  const prev = rowAtOrBefore(rows, prevTradingDay(card.week));
  const baseDir = card.base?.dir ?? null;
  // 전환 1: 종가가 플립 중립대 밖 반대쪽에서 이틀
  let switchFlip = null;
  if (card.flip > 0 && card.bandPct > 0 && baseDir) {
    let run = 0;
    for (const r of wk) {
      const d = (r.close - card.flip) / card.flip;
      const against = baseDir === 'up' ? d < -card.bandPct : d > card.bandPct;
      run = against ? run + 1 : 0;
      if (run >= SCN.flipDays) { switchFlip = r.date; break; }
    }
  }
  // 전환 2: VIX 하루 2pt 넘게 시나리오 반대로
  let switchVix = null;
  if (baseDir) {
    let p = prev;
    for (const r of wk) {
      if (p?.vix > 0 && r.vix > 0) {
        const dv = r.vix - p.vix;
        if ((baseDir === 'up' && dv >= SCN.vixDayPts) || (baseDir === 'down' && dv <= -SCN.vixDayPts)) { switchVix = r.date; break; }
      }
      p = r;
    }
  }
  const closes = wk.map(r => r.close);
  const hiC = closes.length ? Math.max(...closes) : null, loC = closes.length ? Math.min(...closes) : null;
  const last = wk[wk.length - 1] ?? null;
  return {
    days: wk.length, last,
    hitUp: card.upper && hiC != null ? hiC >= card.upper.strike : null,
    hitDown: card.lower && loC != null ? loC <= card.lower.strike : null,
    switchFlip, switchVix,
    weekRet: prev?.close > 0 && last ? last.close / prev.close - 1 : null,
    endVsPin: card.pin && last && last.date === card.end ? +(last.close - card.pin.strike).toFixed(2) : null,
    complete: !!(last && last.date === card.end),
  };
}

// ─── 종목 (조회 탭) ──────────────────────────────────────────────
// 만기마다 따로 판정해 통과한 것만 카드로 보여 준다 (2026-12-20 원장님 확인)
//   1. 만기가 있음: 0DTE = 오늘 만기, 주간 = 이번 주 마지막 거래일 만기(월물 아님), 월간 = 이번 달 월물
//   2. 1σ 범위 안 거래: OI 0DTE 2만·주간 1만·월간 2만 계약 이상, 0DTE는 오늘 거래량 2만 이상,
//      ATM 호가 스프레드(근처 5개 행사가 중간값) 0DTE 10%·나머지 5% 이하 또는 0.05달러 이하,
//      OI 500 이상 행사가 5개 이상. 정규장 밖 호가면 스프레드는 판정 보류
//   3. 헤지 규모: 1% 움직일 때 그 만기 딜러 헤지(총 감마) ÷ 20일 평균 거래대금. 0.5% 미만이면
//      탈락시키지 않고 "딜러 영향 약함"만 붙인다 (2026-12-20 원장님 확인: 거래대금이 큰 대형주는
//      한 만기 헤지로는 비율이 낮게 나와서, 시나리오를 얼마나 믿을지 판단하는 데만 쓴다)
//   처음 2주(showFailedUntil 전)는 떨어진 만기도 수치를 보여 준다
export const GATE = {
  '0dte':  { oi: 20000, vol: 20000, spread: 0.10 },
  weekly:  { oi: 10000, spread: 0.05 },
  monthly: { oi: 20000, spread: 0.05 },
  spreadAbs: 0.05, strikeOi: 500, strikeCount: 5, gexAdvPct: 0.005, advDays: 20,
  showFailedUntil: '2027-01-04',
};

// 20일 평균 거래대금 ($). closes: [{date, close, volume}]
export function avgDollarVolume(closes, n = GATE.advDays) {
  const rows = (closes ?? []).filter(r => r?.close > 0 && r?.volume > 0).slice(-n);
  if (rows.length < Math.min(10, n)) return null;
  return rows.reduce((a, r) => a + r.close * r.volume, 0) / rows.length;
}

// 조회 응답 expirations(객체) → 볼 만기 날짜
//   주말·마지막 거래일 마감 뒤에는 주간을 다음 주로
export function pickStockExpiries(expirations, today, { afterClose = false } = {}) {
  const dates = Object.keys(expirations ?? {}).sort();
  const has = d => dates.includes(d);
  const zero = isTradingDay(today) && !afterClose && has(today) ? today : null;
  const weekOver = !isTradingDay(today) ? (today > weekEnd(today) || weekStart(today) > today)
    : (today === weekEnd(today) && afterClose);
  const wDay = weekOver ? nextTradingDay(today) : today;
  const wEnd = weekEnd(wDay);
  const cal = activeMonth(today);
  const isMonthly = d => d === monthlyOpex(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1);
  // 이번 주 마지막 거래일 만기가 정석. 없으면 그 주 안의 마지막 만기 (오늘 0DTE와 같으면 0DTE로만)
  const inWeek = dates.filter(d => d >= wDay && d <= wEnd && !isMonthly(d) && d !== zero);
  const weekly = inWeek.length ? inWeek[inWeek.length - 1] : null;
  // 월간: 카드가 보는 달의 월물 (만기가 지나면 activeMonth가 이미 다음 달)
  const monthly = has(cal.opex) ? cal.opex : null;
  return { zero, weekly, monthly, wDay, cal };
}

function _sum(arr, f) { return arr.reduce((a, x) => a + (f(x) || 0), 0); }

// 만기 하나 판정
//   exp: 조회 응답 expirations[date] ({strikes, atm_iv, atm_spread_pct}), n: 남은 거래일(0DTE는 남은 장 비율)
export function expiryGate(kind, date, exp, spot, n, adv, nowMs) {
  const g = GATE[kind];
  const iv = exp?.atm_iv;
  const strikes = exp?.strikes ?? [];
  if (!g || !(spot > 0) || !(iv > 0) || !strikes.length) {
    return { kind, date, pass: false, checks: [{ key: 'data', label: '데이터', pass: false, text: 'IV나 행사가가 없음' }] };
  }
  const sigmaPct = iv * Math.sqrt(Math.max(n, 0.05) / 252);
  const lo = spot * (1 - sigmaPct), hi = spot * (1 + sigmaPct);
  const inBand = strikes.filter(s => s.strike >= lo && s.strike <= hi);
  const oiOf = s => (s.call_oi ?? s.callOI ?? 0) + (s.put_oi ?? s.putOI ?? 0);
  const oi = _sum(inBand, oiOf);
  const vol = _sum(inBand, s => (s.callVolume ?? 0) + (s.putVolume ?? 0));
  const busy = inBand.filter(s => oiOf(s) >= GATE.strikeOi).length;
  const spread = exp.atm_spread_pct ?? null;
  const spreadAbs = exp.atm_spread_abs ?? null;
  const spreadOff = exp.atm_spread_status === 'off_hours';
  const spreadPass = spreadOff || spread == null ? null
    : spread <= g.spread || (spreadAbs != null && spreadAbs <= GATE.spreadAbs);
  const spreadText = spreadOff ? '장 마감 뒤 호가라 판정 보류 (장중에 다시 판정)'
    : spread == null ? '호가 없음 (다시 받으면 생김)'
    : `${(spread * 100).toFixed(1)}%${spreadAbs != null ? ` · $${spreadAbs.toFixed(2)}` : ''} (기준 ${(g.spread * 100).toFixed(0)}% 또는 $${GATE.spreadAbs.toFixed(2)} 이하)`;
  // 총 감마: 콜·풋 OI 모두 (딜러 방향과 상관없이 헤지 규모)
  const T = Math.max((expiryCloseMsLocal(date) - nowMs) / (365 * 86400000), 1 / (365 * 24 * 4));
  let gross = 0;
  for (const s of strikes) {
    const ivk = s.avg_iv ?? s.call_iv ?? s.put_iv ?? iv;
    const gr = bsGreeks(spot, s.strike, T * 365, ivk);
    gross += oiOf(s) * gr.gamma;
  }
  const grossUsd = gross * 100 * spot * spot * 0.01;
  const ratio = adv > 0 ? grossUsd / adv : null;
  const weak = ratio != null && ratio < GATE.gexAdvPct;
  const k = n => n >= 10000 ? `${+(n / 10000).toFixed(1)}만` : Math.round(n).toLocaleString('en-US');
  const checks = [
    { key: 'oi', label: '범위 안 OI', pass: oi >= g.oi, text: `${k(oi)}계약 (기준 ${k(g.oi)})` },
    ...(g.vol ? [{ key: 'vol', label: '오늘 거래량', pass: vol >= g.vol, text: `${k(vol)}계약 (기준 ${k(g.vol)})` }] : []),
    { key: 'spread', label: 'ATM 스프레드', pass: spreadPass, text: spreadText },
    { key: 'strikes', label: `OI ${GATE.strikeOi} 이상 행사가`, pass: busy >= GATE.strikeCount, text: `${busy}개 (기준 ${GATE.strikeCount}개)` },
    // 탈락 조건이 아님 (pass는 늘 null), 기준 미만이면 weak
    { key: 'gex', label: '헤지 규모 ÷ 거래대금', pass: null, warn: weak,
      text: ratio == null ? '거래대금 없음' : `${(ratio * 100).toFixed(2)}% (기준 ${+(GATE.gexAdvPct * 100).toFixed(2)}%${weak ? ', 딜러 영향 약함' : ''})` },
  ];
  const pass = checks.every(c => c.pass !== false) && checks.find(c => c.key === 'oi').pass === true;
  return { kind, date, pass, weak, checks, sigmaPct, band: { lo, hi }, oi, vol, spread, ratio, grossUsd };
}

function expiryCloseMsLocal(date) {
  const [y, m, d] = date.split('-').map(Number);
  const nth = (mon, n) => { let c = 0; for (let day = 1; day <= 31; day++) { const dt = new Date(Date.UTC(y, mon, day)); if (dt.getUTCMonth() !== mon) break; if (dt.getUTCDay() === 0 && ++c === n) return day; } return null; };
  const md = m * 100 + d;
  const dst = md >= 300 + nth(2, 2) && md < 1100 + nth(10, 1);
  return Date.UTC(y, m - 1, d, 16 + (dst ? 4 : 5));
}

// 남은 장 비율 (0DTE 범위용). 장 전이면 1, 마감이면 0
export function sessionLeftFrac(date, nowMs) {
  const close = expiryCloseMsLocal(date);
  return Math.min(1, Math.max(0, (close - nowMs) / (6.5 * 3600000)));
}

// 종목 0DTE: 조회 시점 범위·위아래 목표·피닝 (채점 없음)
//   t: 판단 엔진 모양 ticker (toJudgeTicker), date: 오늘 만기
export function zeroDteLevels(t, date, nowMs) {
  const S = t?.spot_price;
  const e = (t?.expiries ?? []).find(x => x.expiry_date === date);
  if (!(S > 0) || !e || !(e.atm_iv > 0)) return null;
  const frac = Math.max(sessionLeftFrac(date, nowMs), 0.05);
  const sigmaPct = e.atm_iv * Math.sqrt(frac / 252);
  const lo = S * (1 - sigmaPct), hi = S * (1 + sigmaPct);
  const rows = weeklyFlows([e], S, nowMs, date).filter(r => r.strike >= lo && r.strike <= hi);
  const maxAbs = arr => arr.reduce((b, r) => (!b || Math.abs(r.vannaM) > Math.abs(b.vannaM) ? r : b), null);
  const up = maxAbs(rows.filter(r => r.strike > S)), dn = maxAbs(rows.filter(r => r.strike < S));
  let pin = null;
  for (const r of rows) if (r.gexM > 0 && (!pin || r.gexM > pin.gexM)) pin = r;
  const near = rows.filter(r => Math.abs(r.strike - S) <= S * sigmaPct * 0.25);
  const nearGex = near.reduce((a, r) => a + r.gexM, 0);
  const tgt = r => r ? { strike: r.strike, vannaM: +r.vannaM.toFixed(2) } : null;
  return { date, spot: S, atmIv: e.atm_iv, sigmaPct, band: { lo, hi }, upper: tgt(up), lower: tgt(dn),
    pin: pin && nearGex >= 0 ? { strike: pin.strike, gexM: +pin.gexM.toFixed(2) } : null, noPin: !pin || nearGex < 0 };
}
