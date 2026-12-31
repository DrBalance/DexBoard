// ============================================
// judge-engine.js — 판단 탭 계산 엔진 (DOM 없음, node 단독 테스트 가능)
//
// 판단 틀: Claude Doc "DexBoard 판단 틀과 예측 채점표"
//   국면 4가지(압축·해제·확대·되돌림) + 중립대, 바나 관문 4개, 지수 우선 규칙
//
// 규약 (모든 금액 단위 $M)
//   딜러 포지션 가정: 콜 롱(+call_oi), 풋 숏(−put_oi)  — 기존 DexBoard와 같음
//   GEX      : 현재가 1% 움직일 때 딜러 델타 변화. 양수 = 롱감마(오르면 팔고 내리면 삼)
//   DEX      : 미결제약정 델타 합 (콜 +, 풋 −). 풋 델타 = 콜 델타 − 1 (Radar 엔진과 같음)
//   vanna1   : IV가 1 vol-pt(0.01) 내릴 때 딜러가 사는 주식. 양수 = IV 하락 시 매수
//   charm1d  : 하루가 지날 때 딜러가 사는 주식. 양수 = 시간 경과 시 매수
//   남은 기간: 만기일 16:00 미 동부(서머타임 반영)까지 실제 시간. 일 단위 반올림 안 함
//   IV      : 콜은 call_iv, 풋은 put_iv (없으면 avg_iv) — 스트라이크마다 따로
// 임계값은 모두 잠정치(JUDGE_THRESHOLDS). 채점이 쌓이면 조정한다.
// ============================================

import { bsGreeks, expiryMetrics, opexCalendar } from './radar-engine.js';

const YEAR_MS = 365 * 24 * 3600 * 1000;
const DAY_Y   = 1 / 365;
const MIN_T   = 15 / (365 * 24 * 60);   // 15분 — 만기 직전 감마 폭주 방지

export const JUDGE_THRESHOLDS = {
  sweepRange:     0.12,   // 플립 탐색 범위 ±12%
  sweepStep:      0.005,  // 0.5% 간격으로 부호 전환 탐색 후 이분법
  bandSigma:      1.0,    // 중립대 반폭 = 하루 1σ 기대 움직임 × 이 값 (SPY IV 15%면 약 0.95%)
  bandMinPct:     0.005,  // 중립대 최소 반폭 0.5%
  gexStrong:      0.30,   // |GEX 순비율| ≥ 0.30 강, ≥ 0.10 보통, 미만 약
  gexMid:         0.10,
  // IV 방향은 SPY 30일 IV(만기 보간)의 5일 변화로 본다. 이력이 부족하면 VIX로 대신한다.
  vixCalmChg:     0.03,   // 압축 조건: IV 5일 변화 ≤ +3% (하락 또는 횡보)
  revertDrop:     0.15,   // 되돌림: IV가 5일 고점보다 15% 넘게 내려옴
  revertSpike:    0.20,   // 되돌림: 그 5일 고점이 5일 저점보다 20% 넘게 높았음 (급등이 있었음)
  cmMinDte:       7,
  ivHistSince:    '2026-12-16', // 옵션체인 공급자를 CBOE → Marketdata.app으로 바꾼 날. 그 전 IV는 계산 방식이 달라 비교에서 뺌      // 상수 만기 IV 보간에 쓰는 최소 만기 (그보다 짧은 만기는 IV가 튐)
  termInvert:     1.0,    // 기간구조 30일 IV ÷ 90일 IV > 1 = 역전 (VIX 기간구조 역전의 대용)
  ivRangeMinDays: 15,     // 관문1 '최근 범위 고점' 판정에 필요한 최소 이력 일수
  gateIvHighPos:  0.70,   // 관문1: 최근 5일 IV 고점이 이력 범위의 상위 30% 안
  gateIvTurn:     0.05,   // 관문1: 그 고점보다 5% 넘게 내려옴 (꺾임)
  windowBDays:    14,     // 지지창 = 월간 만기 전 14일 (Radar와 같음)
  // 바나 관문
  gateVixMove:    0.10,   // 관문1: IV 5일 변화 ±10% 이상
  gateVixHigh:    20,     // 관문1: (VIX로 대신할 때만) VIX 20 이상에서 5일 고점 대비 꺾임
  gateEventDays:  3,      // 관문1: FOMC·CPI 앞뒤 3일
  ivShockRel:     0.10,   // 관문2: 예상 IV 변화 = ATM IV의 10% (VIX 20 → 2pt)
  gateFlowRatio:  0.5,    // 관문2: 바나 흐름 ≥ 감마 흐름 × 0.5
  gateTimeDays:   3,      // 관문3: 다음 월간 만기까지 3일 이상
  gateSkew:       0.10,   // 관문4: 정규화 풋 스큐 ≥ 0.10 (1년 범위 기록이 쌓이면 백분위로 교체)
  vannaGatesMin:  2,      // 관문 2개 이상 통과 = 바나가 중요한 주
  charmFlowRatio: 0.25,   // 참 조건: 하루 참 흐름 ≥ 감마 흐름 × 0.25
  rvDays:         21,
  rv1yDays:       252,    // 1년 실현변동성 (거래일 252일). 21일만 보면 최근 한 달이 조용하거나 시끄러울 때 판단이 쏠린다
};

// 일정 (미 동부 날짜). 판단 틀 문서의 "다가오는 일정"에서 옮김 — 새 일정은 여기에 추가
export const EVENTS = [
  { date: '2026-12-16', kind: 'VIX', label: 'VIX 만기' },
  { date: '2026-12-18', kind: 'OPEX', label: '분기 만기' },
  { date: '2026-12-31', kind: 'QEND', label: '분기 말, JPM 칼라 롤' },
  { date: '2027-01-13', kind: 'CPI', label: 'CPI(12월분)' },
  { date: '2027-01-15', kind: 'OPEX', label: '월간 만기' },
  { date: '2027-01-20', kind: 'VIX', label: 'VIX 만기' },
  { date: '2027-01-27', kind: 'FOMC', label: 'FOMC' },
];

// ─── 시간 ─────────────────────────────────────────────────────────
// 미국 서머타임: 3월 둘째 일요일 ~ 11월 첫째 일요일
function nthSunday(year, month, n) {
  let count = 0;
  for (let d = 1; d <= 31; d++) {
    const dt = new Date(Date.UTC(year, month, d));
    if (dt.getUTCMonth() !== month) break;
    if (dt.getUTCDay() === 0 && ++count === n) return d;
  }
  return null;
}

export function isUsDst(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const start = nthSunday(y, 2, 2);   // 3월
  const end   = nthSunday(y, 10, 1);  // 11월
  const md = m * 100 + d;
  return md >= 300 + start && md < 1100 + end;
}

// 만기일 16:00 미 동부의 UTC ms
export function expiryCloseMs(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const utcHour = isUsDst(dateStr) ? 20 : 21;
  return Date.UTC(y, m - 1, d, utcHour);
}

// 남은 기간(년). expiry_date가 없으면 dte(일)로 대체
export function yearsToExpiry(expiry, nowMs) {
  if (expiry?.expiry_date && nowMs != null) {
    return (expiryCloseMs(expiry.expiry_date) - nowMs) / YEAR_MS;
  }
  return (expiry?.dte ?? 0) / 365;
}

// ─── 다리(leg) 구성 ───────────────────────────────────────────────
// legs: [{K, T, iv, q, put, oi, expiry}]  q = 딜러 수량 (콜 +oi, 풋 −oi)
export function buildLegs(expiries, nowMs) {
  const legs = [];
  for (const e of (expiries ?? [])) {
    const T = yearsToExpiry(e, nowMs);
    if (!(T > 0)) continue;
    for (const s of (e.strikes ?? [])) {
      const callOI = s.call_oi ?? 0, putOI = s.put_oi ?? 0;
      const civ = s.call_iv ?? s.avg_iv ?? s.put_iv;
      const piv = s.put_iv  ?? s.avg_iv ?? s.call_iv;
      if (callOI > 0 && civ > 0) legs.push({ K: s.strike, T, iv: civ, q:  callOI, oi: callOI, put: false, expiry: e.expiry_date });
      if (putOI  > 0 && piv > 0) legs.push({ K: s.strike, T, iv: piv, q: -putOI,  oi: putOI,  put: true,  expiry: e.expiry_date });
    }
  }
  return legs;
}

function callDeltaAt(S, K, T, iv) {
  if (T <= 0) return S > K ? 1 : S < K ? 0 : 0.5;
  return bsGreeks(S, K, Math.max(T, MIN_T) * 365, iv).delta;
}

// ─── 노출 계산 ────────────────────────────────────────────────────
// tShift: 지금부터 몇 년 뒤 시점으로 볼지 (텀스트럭처용). 그 시점에 만기가 지난 다리는 뺀다.
export function gexAt(S, legs, tShift = 0) {
  let gex = 0;
  for (const l of legs) {
    const T = l.T - tShift;
    if (T <= 0) continue;
    const g = bsGreeks(S, l.K, Math.max(T, MIN_T) * 365, l.iv).gamma;
    gex += l.q * g;
  }
  return gex * 100 * S * S * 0.01 / 1e6;
}

export function exposures(S, legs, tShift = 0) {
  let gex = 0, gross = 0, dex = 0, vanna1 = 0, charm1d = 0;
  for (const l of legs) {
    const T = l.T - tShift;
    if (T <= 0) continue;
    const Te = Math.max(T, MIN_T);
    const g = bsGreeks(S, l.K, Te * 365, l.iv);
    gex   += l.q * g.gamma;
    gross += Math.abs(l.q * g.gamma);
    const dOpt = l.put ? g.delta - 1 : g.delta;      // 풋 델타 = 콜 델타 − 1
    dex   += dOpt * l.oi;
    // 바나: IV 1pt 하락 때 델타 변화 (콜·풋 같음) → 딜러 헤지 흐름 = −q·dΔ
    const dVol = callDeltaAt(S, l.K, Te, Math.max(l.iv - 0.01, 0.005)) - g.delta;
    vanna1 += -l.q * dVol;
    // 참: 하루 지날 때 델타 변화. 하루 안에 만기면 만기 델타(0/1)까지
    const dDay = callDeltaAt(S, l.K, T - DAY_Y, l.iv) - g.delta;
    charm1d += -l.q * dDay;
  }
  const k = 100 * S / 1e6;
  return {
    gex:     gex * 100 * S * S * 0.01 / 1e6,
    gross:   gross * 100 * S * S * 0.01 / 1e6,
    dex:     dex * k,
    vanna1:  vanna1 * k,
    charm1d: charm1d * k,
  };
}

// 현재가 근처에서 GEX 부호가 바뀌는 가격 (가격을 움직여 다시 계산하는 진짜 제로감마)
// 반환: { flip, side } side = 'found' | 'allPositive' | 'allNegative' | 'none'
export function findFlip(S0, legs, tShift = 0, range = JUDGE_THRESHOLDS.sweepRange, step = JUDGE_THRESHOLDS.sweepStep) {
  if (!legs.length || !(S0 > 0)) return { flip: null, side: 'none' };
  const f = s => gexAt(s, legs, tShift);
  const g0 = f(S0);
  if (g0 === 0) return { flip: S0, side: 'found' };
  const n = Math.round(range / step);
  let prevUp = S0, prevDn = S0, gUp = g0, gDn = g0;
  for (let i = 1; i <= n; i++) {
    const up = S0 * (1 + i * step), dn = S0 * (1 - i * step);
    const gu = f(up), gd = f(dn);
    const upCross = Math.sign(gu) !== Math.sign(gUp);
    const dnCross = Math.sign(gd) !== Math.sign(gDn);
    if (upCross || dnCross) {
      // 둘 다면 현재가에 가까운 쪽 = 같은 거리이므로 GEX 기울기가 큰 쪽 대신 아래쪽(보수적) 선택
      const [a, b, ga] = dnCross ? [dn, prevDn, gd] : [prevUp, up, gUp];
      return { flip: bisect(f, a, b, ga), side: 'found' };
    }
    prevUp = up; prevDn = dn; gUp = gu; gDn = gd;
  }
  return { flip: null, side: g0 > 0 ? 'allPositive' : 'allNegative' };
}

function bisect(f, a, b, fa) {
  for (let i = 0; i < 18; i++) {
    const m = (a + b) / 2;
    const fm = f(m);
    if (Math.sign(fm) === Math.sign(fa)) { a = m; fa = fm; } else { b = m; }
  }
  return (a + b) / 2;
}

// GEX 프로필 (가격별 GEX) — 차트용
export function gexProfile(S0, legs, range = 0.08, points = 33) {
  const out = [];
  for (let i = 0; i < points; i++) {
    const s = S0 * (1 - range + (2 * range * i) / (points - 1));
    out.push({ price: s, gex: gexAt(s, legs) });
  }
  return out;
}

// ─── 행사가별 감마 ────────────────────────────────────────────────
// 지금 현재가에서 행사가마다 걸린 딜러 GEX ($M, 1% 움직임당). exposures()와 같은 부호·단위.
//   call: 콜 OI 몫 (+), put: 풋 OI 몫 (−), net: 둘의 합
//   expiries: 포함할 만기 날짜 Set (없으면 전부)
export function strikeGamma(S, legs, { expiries = null } = {}) {
  const by = new Map();
  for (const l of legs) {
    if (expiries && !expiries.has(l.expiry)) continue;
    if (!(l.T > 0)) continue;
    const g = bsGreeks(S, l.K, Math.max(l.T, MIN_T) * 365, l.iv).gamma;
    const v = l.q * g * 100 * S * S * 0.01 / 1e6;
    let r = by.get(l.K);
    if (!r) { r = { strike: l.K, call: 0, put: 0, net: 0 }; by.set(l.K, r); }
    if (l.put) r.put += v; else r.call += v;
    r.net += v;
  }
  return [...by.values()].sort((a, b) => a.strike - b.strike);
}

// ─── 감마 텀스트럭처 (앞으로) ─────────────────────────────────────
// 오늘 미결제약정이 그대로라는 가정에서, 각 만기가 지난 직후 남는 감마와 플립.
// 남은 만기들은 그 시점까지 시간이 흐른 상태로 다시 계산 (시간 감쇠 포함).
export function termStructure(S0, legs, { maxRows = 20, withFlip = true } = {}) {
  const byExp = new Map();
  for (const l of legs) {
    if (!byExp.has(l.expiry)) byExp.set(l.expiry, { expiry: l.expiry, T: l.T, legs: [] });
    byExp.get(l.expiry).legs.push(l);
  }
  const exps = [...byExp.values()].sort((a, b) => a.T - b.T);
  const totalNow = exposures(S0, legs);
  const grossNow = totalNow.gross || 1;
  const nowFlip = withFlip ? findFlip(S0, legs) : { flip: null, side: 'none' };

  const rows = [{
    key: 'now', expiry: null, days: 0,
    gexOwn: null, ownShare: null, netShare: null,
    gexAfter: totalNow.gex, charmAfter: totalNow.charm1d,
    flipAfter: nowFlip.flip, flipSide: nowFlip.side,
  }];

  for (const e of exps.slice(0, maxRows)) {
    const own = exposures(S0, e.legs);
    const tShift = e.T + 1e-6;
    const remaining = legs.filter(l => l.T > e.T + 1e-9);
    const after = exposures(S0, remaining, tShift);
    const fl = withFlip && remaining.length ? findFlip(S0, remaining, tShift) : { flip: null, side: 'none' };
    rows.push({
      key: e.expiry, expiry: e.expiry, days: e.T * 365,
      // ownShare: 총감마 기준 (콜·풋 감마 절대값 합 ÷ 지금 전체 절대값 합)
      // netShare: 순GEX 기준 (그 만기 순GEX ÷ 지금 순GEX, 부호 포함). 지금 순GEX가 0이면 null
      gexOwn: own.gex, ownShare: own.gross / grossNow,
      netShare: Math.abs(totalNow.gex) > 1e-9 ? own.gex / totalNow.gex : null,
      gexAfter: after.gex, charmAfter: after.charm1d,
      flipAfter: fl.flip, flipSide: fl.side,
    });
  }
  return rows;
}

// 감마 추이 요약: 다음 만기·다음 월간 만기 뒤 감마가 커지는지 풀리는지
export function termTrend(rows, monthlyExpiry = null) {
  if (!rows?.length) return null;
  const now = rows[0].gexAfter;
  const next = rows[1] ?? null;
  const monthly = monthlyExpiry ? rows.find(r => r.expiry === monthlyExpiry) ?? null : null;
  const describe = (from, to) => {
    if (to == null || from == null) return null;
    if (Math.sign(from) !== Math.sign(to) && to !== 0) return from < 0 ? '음감마 해소 → 양감마' : '양감마 → 음감마 전환';
    const ch = Math.abs(from) > 0 ? (Math.abs(to) - Math.abs(from)) / Math.abs(from) : 0;
    const word = from >= 0 ? '양감마' : '음감마';
    if (ch <= -0.25) return `${word} 축소 (${Math.round(ch * 100)}%)`;
    if (ch >= 0.25)  return `${word} 확대 (+${Math.round(ch * 100)}%)`;
    return `${word} 유지 (${ch >= 0 ? '+' : ''}${Math.round(ch * 100)}%)`;
  };
  return {
    afterNext:    next ? { expiry: next.expiry, text: describe(now, next.gexAfter), share: next.ownShare,
                           netShare: next.netShare ?? null, gexOwn: next.gexOwn ?? null } : null,
    afterMonthly: monthly ? { expiry: monthly.expiry, text: describe(now, monthly.gexAfter) } : null,
  };
}

// ─── 가격·변동성 ──────────────────────────────────────────────────
// closes: 오름차순 종가 배열. 최근 n일 로그수익률 표준편차 × √252
export function realizedVol(closes, n = JUDGE_THRESHOLDS.rvDays) {
  const c = (closes ?? []).filter(v => v > 0);
  if (c.length < n + 1) return null;
  const tail = c.slice(-(n + 1));
  const r = [];
  for (let i = 1; i < tail.length; i++) r.push(Math.log(tail[i] / tail[i - 1]));
  const mean = r.reduce((a, b) => a + b, 0) / r.length;
  const v = r.reduce((a, b) => a + (b - mean) ** 2, 0) / (r.length - 1);
  return Math.sqrt(v) * Math.sqrt(252);
}

// 30일에 가장 가까운 만기 (ATM IV·스큐 기준 만기)
export function refExpiry(expiries, target = 30, nowMs = null) {
  const ok = (expiries ?? []).filter(e => e.atm_iv > 0.05 && e.dte > 0 && !(yearsToExpiry(e, nowMs) <= 0));
  if (!ok.length) return null;
  return ok.reduce((b, e) => Math.abs(e.dte - target) < Math.abs(b.dte - target) ? e : b);
}

// VIX 요약. vixNow: 현재 VIX(없으면 마지막 종가), hist: [{date, vix}] 오름차순 최근 6일
export function vixInfo(vixNow, hist = []) {
  const h = (hist ?? []).filter(x => x?.vix > 0);
  const now = vixNow > 0 ? vixNow : (h.length ? h[h.length - 1].vix : null);
  if (now == null) return { now: null, chg5d: null, max5: null, min5: null };
  const base = h.length ? h[0].vix : null;
  const vals = [...h.map(x => x.vix), now];
  return {
    now,
    chg5d: base ? now / base - 1 : null,
    max5:  Math.max(...vals),
    min5:  Math.min(...vals),
  };
}

// ─── SPY 상수 만기 IV (30일·90일) ─────────────────────────────────
// points: [{ dte, atm_iv }]. 앞뒤 두 만기 사이에서 총분산(σ²·T)을 선형 보간해
// targetDays 만기의 IV를 만든다. 범위 밖이면 가까운 만기가 충분히 가까울 때만 그 값을 쓴다.
export function constantMaturityIv(points, targetDays, minDte = JUDGE_THRESHOLDS.cmMinDte) {
  const pts = (points ?? [])
    .filter(p => p?.atm_iv > 0.05 && p.dte >= minDte)
    .map(p => ({ d: p.dte, iv: p.atm_iv }))
    .sort((a, b) => a.d - b.d);
  if (!pts.length) return null;
  const first = pts[0], last = pts[pts.length - 1];
  if (targetDays <= first.d) return first.d <= targetDays * 1.5 ? first.iv : null;
  if (targetDays >= last.d) return last.d >= targetDays * 0.8 ? last.iv : null;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1];
    if (targetDays < a.d || targetDays > b.d) continue;
    if (b.d === a.d) return (a.iv + b.iv) / 2;
    const wa = a.iv ** 2 * a.d, wb = b.iv ** 2 * b.d;
    const w = wa + (wb - wa) * (targetDays - a.d) / (b.d - a.d);
    return w > 0 ? Math.sqrt(w / targetDays) : null;
  }
  return null;
}

// 시장 IV 요약 (판단의 IV 방향 기준)
//   termNow:  { date, iv30, iv90 }  dex:spy 전체 만기에서 만든 지금 값 (90일까지 있음)
//   termHist: [{ date, iv30, iv90 }] 같은 출처의 일별 이력
//   scrNow30: 스크리너 체인(60일까지)에서 만든 지금 30일 IV
//   scrHist:  [{ date, iv30 }] 스크리너 이력 (dex 이력이 쌓이기 전 30일 방향용)
// 반환 필드는 vixInfo와 같은 이름(now, chg5d, max5, min5)을 써서 판단 로직이 그대로 읽는다.
export function marketIvInfo({ termNow = null, termHist = [], scrNow30 = null, scrHist = [], today = null,
  since = JUDGE_THRESHOLDS.ivHistSince } = {}) {
  const T = JUDGE_THRESHOLDS;
  const series = (arr, k, now, nowDate) => {
    const out = (arr ?? []).filter(x => x?.[k] > 0 && x.date && (!since || x.date >= since) && (!nowDate || x.date < nowDate))
      .sort((a, b) => (a.date < b.date ? -1 : 1));
    // 오늘 수집 전이면 마지막 이력이 지금 값과 같다 → 겹치지 않게 뺀다
    while (out.length && now != null && Math.abs(out[out.length - 1][k] - now) < 1e-9) out.pop();
    return out.map(x => x[k]);
  };
  const tNow30 = termNow?.iv30 > 0 ? termNow.iv30 : null;
  const tNow90 = termNow?.iv90 > 0 ? termNow.iv90 : null;
  const tDate = termNow?.date ?? today;
  const h30dex = series(termHist, 'iv30', tNow30, tDate);

  // 30일 방향: 같은 출처 이력끼리 비교 (dex 이력 5일 이상이면 dex, 아니면 스크리너)
  let now30 = null, s30 = [], src30 = null;
  if (tNow30 != null && h30dex.length >= 5) { now30 = tNow30; s30 = h30dex; src30 = 'dex'; }
  else if (scrNow30 > 0) { now30 = scrNow30; s30 = series(scrHist, 'iv30', scrNow30, today); src30 = 'screener'; }
  else if (tNow30 != null) { now30 = tNow30; s30 = h30dex; src30 = 'dex'; }
  if (now30 == null) return null;

  const chg5d = s30.length >= 3 ? now30 / s30[Math.max(0, s30.length - 5)] - 1 : null;
  const last5 = [...s30.slice(-5), now30];

  const ratio = (tNow30 != null && tNow90 != null) ? tNow30 / tNow90 : null;
  const h90 = series(termHist, 'iv90', tNow90, tDate);

  // 관문1 '최근 범위 고점에서 꺾임': 90일 IV 이력이 쌓였으면 90일, 아니면 30일로 본다
  const useNinety = tNow90 != null && h90.length >= T.ivRangeMinDays;
  const rs = useNinety ? [...h90, tNow90] : [...s30, now30];
  let highTurn = null, rangePos = null;
  if (rs.length >= T.ivRangeMinDays + 1) {
    const lo = Math.min(...rs), hi = Math.max(...rs);
    const nowV = rs[rs.length - 1];
    const recentMax = Math.max(...rs.slice(-6));
    rangePos = hi > lo ? (recentMax - lo) / (hi - lo) : null;
    highTurn = rangePos != null && rangePos >= T.gateIvHighPos && nowV <= recentMax * (1 - T.gateIvTurn);
  }

  return {
    source: 'SPY', src30,
    now: now30, chg5d, max5: Math.max(...last5), min5: Math.min(...last5),
    iv30: now30, iv90: tNow90, ratio,
    inverted: ratio == null ? null : ratio > T.termInvert,
    highTurn, highTurnBy: useNinety ? '90일' : '30일', rangePos,
    histDays: s30.length,
  };
}

// 판단 로직이 읽는 IV 이름표
export function ivLabel(v) {
  return v?.source === 'SPY' ? 'SPY 30일 IV' : 'VIX';
}

export function eventsNear(today, days = JUDGE_THRESHOLDS.gateEventDays, events = EVENTS) {
  const t = Date.parse(today + 'T12:00:00Z');
  return events.filter(e => ['FOMC', 'CPI'].includes(e.kind))
    .filter(e => Math.abs(Date.parse(e.date + 'T12:00:00Z') - t) <= days * 86400000);
}

// ─── 종목(또는 지수) 하나의 판단 재료 ─────────────────────────────
// t: /api/v2/chains 의 ticker  { symbol, spot_price, expiries[], groups }
// ctx: { nowMs, today, calendar, vix (vixInfo), closes (오름차순 종가 배열|null) }
export function analyze(t, ctx, { withTerm = false } = {}) {
  const T = JUDGE_THRESHOLDS;
  const S = t?.spot_price;
  if (!(S > 0) || !t.expiries?.length) return null;
  const legs = buildLegs(t.expiries, ctx.nowMs);
  if (!legs.length) return null;

  const ex = exposures(S, legs);
  const fl = findFlip(S, legs);
  const ref = refExpiry(t.expiries, 30, ctx.nowMs);
  const atmIv = constantMaturityIv(t.expiries, 30) ?? ref?.atm_iv ?? null;   // 30일 만기 보간 IV
  const dailyMovePct = atmIv ? atmIv / Math.sqrt(252) : null;           // 하루 1σ (소수)
  const bandPct = Math.max(T.bandMinPct, (dailyMovePct ?? 0.01) * T.bandSigma);
  const flip = fl.flip;
  const distPct = flip ? (S - flip) / flip : null;
  const distBands = distPct != null ? distPct / bandPct : null;

  let position;
  if (flip == null) position = fl.side === 'allPositive' ? 'above' : fl.side === 'allNegative' ? 'below' : 'unknown';
  else position = distPct > bandPct ? 'above' : distPct < -bandPct ? 'below' : 'band';

  const gexNorm = ex.gross ? ex.gex / ex.gross : 0;
  const gexSize = Math.abs(gexNorm) >= T.gexStrong ? '강' : Math.abs(gexNorm) >= T.gexMid ? '보통' : '약';

  const rv = realizedVol(ctx.closes);
  const ivMinusRv = (atmIv != null && rv != null) ? atmIv - rv : null;
  // 1년 실현변동성: 긴 종가(ctx.closesLong)가 있으면 그것으로, 없으면 closes가 1년치일 때만
  const rv1y = realizedVol(ctx.closesLong ?? ctx.closes, T.rv1yDays);
  const ivMinusRv1y = (atmIv != null && rv1y != null) ? atmIv - rv1y : null;

  // 흐름 비교 ($M)
  const gammaFlow = dailyMovePct != null ? Math.abs(ex.gex) * dailyMovePct * 100 : null;  // 하루 1σ 움직임 때 헤지
  const ivShockPts = atmIv != null ? atmIv * T.ivShockRel * 100 : null;                  // vol-pt
  const vannaFlow = ivShockPts != null ? ex.vanna1 * ivShockPts : null;                 // IV가 그만큼 내릴 때 딜러 매수

  // 스큐: Radar expiryMetrics의 정규화 풋 스큐 (기준 만기)
  const skewRel = ref ? expiryMetrics(S, ref).skewRel : null;

  // 벽: 8주 콜 OI 피크(현재가 위), 풋 OI 피크(현재가 아래)
  const callOI = new Map(), putOI = new Map();
  for (const e of t.expiries) {
    // 0DTE 포함, 이미 마감된 만기는 제외
    const yrs = yearsToExpiry(e, ctx.nowMs);
    if (!(yrs > 0 && yrs * 365 <= 56)) continue;
    for (const s of (e.strikes ?? [])) {
      if (s.strike > S) callOI.set(s.strike, (callOI.get(s.strike) ?? 0) + (s.call_oi ?? 0));
      if (s.strike < S) putOI.set(s.strike, (putOI.get(s.strike) ?? 0) + (s.put_oi ?? 0));
    }
  }
  const peak = m => { let k = null, v = -1; for (const [kk, vv] of m) if (vv > v) { v = vv; k = kk; } return k; };
  const callWall = peak(callOI), putPeak = peak(putOI);

  // 다음 만기에 사라지는 감마 비중
  const nearest = [...legs].sort((a, b) => a.T - b.T)[0]?.expiry ?? null;
  const nextLegs = legs.filter(l => l.expiry === nearest);
  const nextShare = nearest ? exposures(S, nextLegs).gross / (ex.gross || 1) : null;

  const m = {
    symbol: t.symbol, groups: (t.groups ?? '').split(',').filter(Boolean),
    spot: S, flip, flipSide: fl.side, distPct, distBands, bandPct, position,
    gex: ex.gex, gross: ex.gross, gexNorm, gexSize,
    dex: ex.dex, vanna1: ex.vanna1, charm1d: ex.charm1d,
    atmIv, refExpiry: ref?.expiry_date ?? null, rv, ivMinusRv, rv1y, ivMinusRv1y,
    dailyMovePct, gammaFlow, ivShockPts, vannaFlow, skewRel,
    callWall, putPeak, nextExpiry: nearest, nextShare,
    minDte: Math.min(...t.expiries.map(e => e.dte ?? 999)),
  };
  m.vannaGates = vannaGates(m, ctx);
  m.charmGate  = charmGate(m, ctx);
  m.regime     = regime(m, ctx);
  if (withTerm) {
    m.term = termStructure(S, legs);
    m.trend = termTrend(m.term, ctx.calendar?.opex);
    m.profile = gexProfile(S, legs);
  }
  return m;
}

// ─── 바나 관문 4개 ────────────────────────────────────────────────
export function vannaGates(m, ctx) {
  const T = JUDGE_THRESHOLDS;
  const v = ctx.iv ?? ctx.vix ?? {};
  const term = ctx.ivTerm ?? (v.source === 'SPY' ? v : null);
  const ev = ctx.today ? eventsNear(ctx.today) : [];
  const lab = ivLabel(v);

  // 1. IV가 움직일 이유: IV 5일 크게 움직임 · 최근 범위 고점에서 꺾임 · 기간구조 역전 · 일정
  const bigMove = v.chg5d != null && Math.abs(v.chg5d) >= T.gateVixMove;
  const highTurn = v.source === 'SPY'
    ? v.highTurn === true
    : (v.now != null && v.max5 != null && v.max5 >= T.gateVixHigh && v.now <= v.max5 * 0.9);
  const inverted = term?.inverted === true;
  const g1 = (v.chg5d == null && !ev.length && term?.inverted == null) ? null
    : (bigMove || highTurn || inverted || ev.length > 0);
  const g1why = [
    v.chg5d != null ? `${lab} 5일 ${(v.chg5d * 100).toFixed(1)}%` : `${lab} 이력 없음`,
    highTurn ? (v.source === 'SPY' ? `${v.highTurnBy} IV가 최근 범위 고점에서 꺾임` : '고점에서 꺾임') : null,
    term?.ratio != null ? `기간구조 30/90 ${term.ratio.toFixed(2)}${inverted ? ' (역전)' : ''}` : null,
    ev.length ? ev.map(e => `${e.label} ${e.date.slice(5)}`).join(', ') : null,
  ].filter(Boolean).join(' · ');

  // 2. 바나 흐름 ≥ 감마 흐름 × 0.5
  const g2 = (m.vannaFlow == null || !m.gammaFlow) ? null
    : Math.abs(m.vannaFlow) >= m.gammaFlow * T.gateFlowRatio;
  const ratio = (m.vannaFlow != null && m.gammaFlow) ? Math.abs(m.vannaFlow) / m.gammaFlow : null;
  const g2why = ratio != null ? `바나 ÷ 감마 = ${ratio.toFixed(2)}` : '계산 불가';

  // 3. 만기까지 시간이 남음
  const cal = ctx.calendar;
  const daysToOpex = cal && ctx.today
    ? Math.round((Date.parse(cal.opex + 'T12:00:00Z') - Date.parse(ctx.today + 'T12:00:00Z')) / 86400000) : null;
  const g3 = daysToOpex == null ? null : daysToOpex >= T.gateTimeDays;
  const g3why = daysToOpex != null ? `월간 만기 ${cal.opex}까지 ${daysToOpex}일${daysToOpex <= T.windowBDays ? ' (바나·참이 가장 큰 구간)' : ''}` : '—';

  // 4. 줄어들 IV가 쌓여 있음 (풋 스큐)
  const g4 = m.skewRel == null ? null : m.skewRel >= T.gateSkew;
  const g4why = m.skewRel != null ? `풋 스큐 ${(m.skewRel * 100).toFixed(1)}% (절대값 기준, 잠정)` : '스큐 없음';

  const list = [
    { key: 'iv_reason', label: 'IV가 움직일 이유', pass: g1, why: g1why },
    { key: 'flow',      label: '바나 흐름이 감마 흐름만큼 큼', pass: g2, why: g2why, ratio },
    { key: 'time',      label: '만기까지 시간이 남음', pass: g3, why: g3why, daysToOpex },
    { key: 'skew',      label: '줄어들 IV가 쌓여 있음', pass: g4, why: g4why },
  ];
  const passed = list.filter(g => g.pass === true).length;
  // 방향: SPY 30일 IV(없으면 VIX)의 5일 방향으로 IV 방향을 짐작 (종목도 시장 IV 방향을 따름)
  const ivDir = v.chg5d == null ? 0 : v.chg5d > 0.02 ? 1 : v.chg5d < -0.02 ? -1 : 0;
  // vanna1 = IV 하락 때 딜러 매수. IV가 오르면 반대
  const flowDir = ivDir === 0 ? 0 : Math.sign(m.vanna1) * (ivDir < 0 ? 1 : -1);
  return { list, passed, matters: passed >= T.vannaGatesMin, ivDir, flowDir };
}

// ─── 참 조건 ─────────────────────────────────────────────────────
export function charmGate(m, ctx) {
  const T = JUDGE_THRESHOLDS;
  const win = ctx.calendar?.window ?? null;
  const v = ctx.iv ?? ctx.vix ?? {};
  const ivNotRising = v.chg5d == null ? null : v.chg5d <= T.vixCalmChg;
  const ratio = (m.gammaFlow && m.charm1d != null) ? Math.abs(m.charm1d) / m.gammaFlow : null;
  const sizable = ratio == null ? null : ratio >= T.charmFlowRatio;
  const inWindow = win == null ? null : win === 'B';
  const checks = [
    { label: '월간 만기 전 2주(지지창)', pass: inWindow },
    { label: 'IV가 오르지 않음', pass: ivNotRising },
    { label: '참 흐름이 감마 흐름의 1/4 이상', pass: sizable, why: ratio != null ? `참 ÷ 감마 = ${ratio.toFixed(2)}` : null },
  ];
  const matters = checks.every(c => c.pass === true);
  return { checks, matters, ratio, dir: Math.sign(m.charm1d ?? 0) };
}

// ─── 국면 판정 ───────────────────────────────────────────────────
// 반환: { key: 'compress'|'release'|'expand'|'revert', band: bool, label, reasons[], met, total }
export const REGIME_LABEL = {
  compress: '압축', release: '해제', expand: '확대', revert: '되돌림',
};

export function regime(m, ctx) {
  const T = JUDGE_THRESHOLDS;
  const v = ctx.iv ?? ctx.vix ?? {};
  const term = ctx.ivTerm ?? (v.source === 'SPY' ? v : null);
  const lab = ivLabel(v);
  const win = ctx.calendar?.window ?? null;
  const reasons = [];
  const pos = m.position;
  const noFlip = m.flip == null;
  const posText = { above: noFlip ? '±12% 안에 플립 없음 (전부 양감마)' : `현재가가 플립보다 중립대 위 (${fmtPct(m.distPct)})`,
    below: noFlip ? '±12% 안에 플립 없음 (전부 음감마)' : `현재가가 플립보다 중립대 아래 (${fmtPct(m.distPct)})`,
    band: `현재가가 플립 중립대 안 (${fmtPct(m.distPct)}, 중립대 ±${fmtPct(m.bandPct, false)})`,
    unknown: '플립을 못 찾음' }[pos];
  reasons.push(posText);
  reasons.push(`GEX ${m.gex >= 0 ? '양수' : '음수'} (${m.gexSize})`);
  const rvHigh = m.ivMinusRv != null && m.ivMinusRv < 0;
  if (m.ivMinusRv != null) reasons.push(rvHigh ? '실현변동성이 IV보다 높음' : 'IV가 실현변동성보다 높음');
  if (v.chg5d != null) reasons.push(`${lab} 5일 ${v.chg5d >= 0 ? '+' : ''}${(v.chg5d * 100).toFixed(1)}%`);
  if (term?.ratio != null) reasons.push(`기간구조 30/90 ${term.ratio.toFixed(2)} (${term.inverted ? '역전' : '정상'})`);

  // 되돌림: IV 급등 뒤 꺾임 + 플립 재탈환(아래가 아님)
  const spiked = v.max5 != null && v.min5 != null && v.max5 >= v.min5 * (1 + T.revertSpike);
  const falling = v.now != null && v.max5 != null && v.now <= v.max5 * (1 - T.revertDrop);
  if (spiked && falling && pos !== 'below') {
    return out('revert', [`${lab} 급등 뒤 고점에서 내려옴`, ...reasons]);
  }
  // 확대: 플립 아래 + 음감마, 또는 플립 위가 아닌데 실현변동성 > IV
  if ((pos === 'below' && m.gex < 0) || (pos !== 'above' && rvHigh && (v.chg5d ?? 0) > 0)) {
    return out('expand', reasons);
  }
  // 압축: 플립 위 + 양감마 + IV 조용 + IV ≥ 실현변동성 + 지지창
  const calm = v.chg5d == null || v.chg5d <= T.vixCalmChg;
  if (pos === 'above' && m.gex > 0 && calm && !rvHigh && win === 'B') {
    return out('compress', reasons);
  }
  // 그 밖: 해제 (롱감마 약화, 중립대, 약세창, 실현변동성 우위 등)
  const why = [];
  if (pos === 'band') why.push('중립대 안');
  if (win === 'A') why.push('월간 만기 뒤 약세창');
  if (rvHigh && pos === 'above') why.push('플립 위지만 실현변동성이 IV보다 높아 압축으로 보지 않음');
  if (!calm) why.push(`${lab}가 오르는 중`);
  if (pos === 'below' && m.gex >= 0) why.push('플립 아래지만 GEX가 아직 양수');
  return out('release', [...why, ...reasons]);

  function out(key, rs) {
    return { key, label: REGIME_LABEL[key], band: pos === 'band', reasons: rs };
  }
}

function fmtPct(x, sign = true) {
  if (x == null) return '—';
  return `${sign && x >= 0 ? '+' : ''}${(x * 100).toFixed(2)}%`;
}

// ─── 국면 → 추천 전략 ────────────────────────────────────────────
export const STRATEGIES = {
  compress: {
    key: 'range', title: '범위 안 되돌림',
    action: '레벨에서 되돌아온다는 쪽으로 씁니다. 콜월 근처에서 이익을 실현하고, 하락은 짧게 보고 분할 매수합니다. 옵션은 손실이 정해진 프리미엄 매도(풋 크레딧 스프레드, 아이언 콘도르)가 맞습니다.',
    avoid: '이탈을 쫓는 추격 매매',
    scan: '양감마가 강하고 플립 위에 여유가 있는 종목',
  },
  release: {
    key: 'wait', title: '비중 축소, 이탈 확인 뒤 추종',
    action: '헤지로 누르는 힘이 약해 범위가 넓어집니다. 크기를 줄이고 손실이 정해진 구조만 씁니다. 종가가 중립대 밖에서 이틀 버티면 그 방향을 따라갑니다.',
    avoid: '중립대 안에서 방향을 미리 정하는 큰 매매',
    scan: '플립 근처에 있고 다음 만기에 감마가 많이 사라지는 종목 (이탈 대기 목록)',
  },
  expand: {
    key: 'trend', title: '레벨 기준 추세 추종',
    action: '레벨을 깨면 장 막판까지 이어진다는 쪽으로 씁니다. 반등은 플립이나 콜월에서 막힌다고 보고, 바닥 잡기 매수는 하지 않습니다.',
    avoid: '하락 중 바닥 잡기 매수',
    scan: '음감마가 깊고 플립 아래로 멀리 있는 종목 (약세 추종·매수 회피 목록)',
  },
  revert: {
    key: 'rebound', title: '재탈환 확인 뒤 매수',
    action: '플립이나 풋 OI 피크를 다시 넘으면 콜월까지 간다는 쪽으로 씁니다. IV가 빠질 때 딜러 바나 되사기가 연료가 됩니다.',
    avoid: '재탈환 확인 전 선취매',
    scan: '플립을 막 되찾았고 IV 하락 때 딜러 매수(바나)가 큰 종목',
  },
};

// ─── 종목 스캔 점수 (지수 국면이 정한 전략 기준) ─────────────────
// 반환: { score, fit, conflict, why } score가 클수록 우선. fit=false면 목록에서 뺌
export function scanScore(m, strategyKey, indexRegimeKey) {
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
  const d = m.distBands ?? (m.position === 'above' ? 4 : m.position === 'below' ? -4 : 0);
  const gn = m.gexNorm ?? 0;
  const ivEdge = m.ivMinusRv != null && m.atmIv ? m.ivMinusRv / m.atmIv : 0;
  const vr = (m.vannaFlow != null && m.gammaFlow) ? m.vannaFlow / m.gammaFlow : 0;
  let score = 0, fit = false;
  const why = [];

  switch (strategyKey) {
    case 'range':
      fit = gn > 0 && d > 1;
      score = gn * 50 + clamp(d, 0, 4) * 8 + (ivEdge > 0 ? 10 : 0) + ((m.callWall && m.callWall > m.spot) ? 5 : 0);
      why.push(`GEX 순비율 ${(gn * 100).toFixed(0)}%`, `플립 위 ${d.toFixed(1)}밴드`);
      if (ivEdge > 0) why.push('IV > 실현');
      break;
    case 'wait':
      fit = Math.abs(d) <= 1.5;
      score = (1.5 - clamp(Math.abs(d), 0, 1.5)) * 20 + (m.nextShare ?? 0) * 50;
      why.push(`플립 거리 ${d.toFixed(1)}밴드`, `다음 만기 감마 ${Math.round((m.nextShare ?? 0) * 100)}%`);
      break;
    case 'trend':
      fit = gn < 0 && d < -1;
      score = -gn * 50 + clamp(-d, 0, 4) * 8 + (ivEdge < 0 ? 10 : 0);
      why.push(`GEX 순비율 ${(gn * 100).toFixed(0)}%`, `플립 아래 ${(-d).toFixed(1)}밴드`);
      if (ivEdge < 0) why.push('실현 > IV');
      break;
    case 'rebound':
      fit = d >= -0.5 && d <= 2.5 && (m.vanna1 ?? 0) > 0;
      score = clamp(vr, 0, 3) * 20 + clamp((m.skewRel ?? 0) * 100, 0, 30) + (gn > 0 ? 10 : 0);
      why.push(`바나 ÷ 감마 ${vr.toFixed(2)}`, m.skewRel != null ? `풋 스큐 ${(m.skewRel * 100).toFixed(0)}%` : '스큐 없음');
      break;
  }
  // 지수와 충돌: 지수 국면과 종목 감마 성격이 반대
  const conflict = (['expand'].includes(indexRegimeKey) && gn > 0 && m.position === 'above')
    || (['compress', 'revert'].includes(indexRegimeKey) && gn < 0 && m.position === 'below');
  return { score, fit, conflict, why };
}

// ivTerm: marketIvInfo 결과. 5일 변화가 계산되면 IV 방향 기준으로 쓰고, 아니면 VIX로 대신한다.
export function makeContext({ nowMs, today, vixNow, vixHist, ivTerm = null }) {
  return {
    nowMs, today,
    calendar: opexCalendar(today),
    vix: vixInfo(vixNow, vixHist),
    ivTerm,
    iv: ivTerm?.chg5d != null ? ivTerm : null,
  };
}

// ─── SPX + SPY 지수 체인 합치기 ───────────────────────────────────
// SPX 옵션을 SPY 단위로 바꿔 SPY 체인에 더한다.
//   행사가 K_spx → K_spx ÷ ratio (가까운 strikeStep 단위로 반올림), OI → OI × ratio
//   (ratio = SPX ÷ SPY. BS 감마는 1/S에 비례하므로 이렇게 바꾸면 달러 GEX·DEX·바나·참이 그대로 보존된다)
// 같은 만기·행사가는 OI를 더하고 IV는 OI 가중 평균. 만기 ATM IV는 SPY 값을 우선한다.
// spx: /api/v2/spx-chain 응답 { ratio, date, spx_spot, expiries } — 없거나 이상하면 null
export const COMBO_SYMBOL = 'SPX+SPY';

export function combineIndexChains(spy, spx, { strikeStep = 1, symbol = COMBO_SYMBOL } = {}) {
  const k = spx?.ratio;
  if (!(spy?.spot_price > 0) || !(k > 9 && k < 11) || !spx?.expiries?.length) return null;
  const byExp = new Map();
  let spyOi = 0, spxOi = 0;

  const add = (e, conv) => {
    let x = byExp.get(e.expiry_date);
    if (!x) {
      x = { expiry_date: e.expiry_date, dte: e.dte, expiry_type: e.expiry_type, atm_iv: null, _atmSpx: null, _s: new Map() };
      byExp.set(e.expiry_date, x);
    }
    if (conv) x._atmSpx = e.atm_iv ?? x._atmSpx;
    else { x.atm_iv = e.atm_iv ?? x.atm_iv; x.dte = e.dte ?? x.dte; x.expiry_type = e.expiry_type ?? x.expiry_type; }
    const mult = conv ? k : 1;
    for (const s of (e.strikes ?? [])) {
      const K = conv ? Math.round(s.strike / k / strikeStep) * strikeStep : s.strike;
      const coi = (s.call_oi ?? 0) * mult, poi = (s.put_oi ?? 0) * mult;
      if (!(coi > 0 || poi > 0)) continue;
      if (conv) spxOi += coi + poi; else spyOi += coi + poi;
      let a = x._s.get(K);
      if (!a) { a = { strike: K, call_oi: 0, put_oi: 0, cw: 0, cv: 0, pw: 0, pv: 0 }; x._s.set(K, a); }
      const civ = s.call_iv ?? s.avg_iv ?? s.put_iv, piv = s.put_iv ?? s.avg_iv ?? s.call_iv;
      a.call_oi += coi; a.put_oi += poi;
      if (civ > 0) { const w = coi > 0 ? coi : 1e-9; a.cw += w; a.cv += civ * w; }
      if (piv > 0) { const w = poi > 0 ? poi : 1e-9; a.pw += w; a.pv += piv * w; }
    }
  };
  for (const e of (spy.expiries ?? [])) add(e, false);
  for (const e of spx.expiries) add(e, true);

  const expiries = [...byExp.values()]
    .sort((a, b) => a.expiry_date.localeCompare(b.expiry_date))
    .map(x => {
      const strikes = [...x._s.values()].sort((a, b) => a.strike - b.strike).map(a => {
        const call_iv = a.cw > 0 ? a.cv / a.cw : null, put_iv = a.pw > 0 ? a.pv / a.pw : null;
        return {
          strike: a.strike, call_oi: a.call_oi, put_oi: a.put_oi, call_iv, put_iv,
          avg_iv: call_iv && put_iv ? (call_iv + put_iv) / 2 : (call_iv ?? put_iv),
        };
      });
      return { expiry_date: x.expiry_date, dte: x.dte, expiry_type: x.expiry_type, atm_iv: x.atm_iv ?? x._atmSpx, strikes };
    })
    .filter(e => e.strikes.length);

  return {
    symbol, groups: 'INDEX', spot_price: spy.spot_price, expiries,
    combo: {
      ratio: k, spxDate: spx.date ?? null, spxSpot: spx.spx_spot ?? null,
      spxOiShare: spyOi + spxOi > 0 ? spxOi / (spyOi + spxOi) : null,   // SPY 계약 환산 OI 기준
    },
  };
}
