// ============================================
// iv-gap-engine.js — VIX 갭 스캔 (판단 탭, 기존 종목 스캔 옆에 나란히)
//
// 1단계 갭: 종목 30일 IV가 VIX를 얼마나 따라가는지 지난 20거래일로 재고(민감도 β),
//          최근 5거래일 IV 변화가 그 기대에서 얼마나 벗어났는지를 평소 흔들림으로 나눈다.
//            ΔIV, ΔVIX: 하루 변화 (포인트)
//            β, α, σ:   추정 구간 20개 변화로 ΔIV = α + β·ΔVIX 회귀, σ = 잔차 표준편차
//            gap = Σ최근5 ΔIV − β·Σ최근5 ΔVIX,   z = gap ÷ (σ·√n)
//          |z| ≥ 2 이면 후보. z > 0 = 위로 갭(IV가 VIX보다 강함), z < 0 = 아래로 갭
// 2단계 방향: 지수 국면 (판단 탭과 같은 재료: 지수 GEX 부호 + IV 방향 5일 변화, 엇갈리면 애매)
//            상승장 + 위로 갭 → 상승 예상     상승장 + 아래로 갭 → 하락 예상
//            하락장 + 아래로 갭 → 상승 예상   하락장 + 위로 갭 → 하락 예상
//            애매 → 방향 없이 갭만
// 확인 두 개: (1) 최근 5일 주가가 베타 감안 지수(SPY)보다 1% 넘게 예상 방향으로 갔는가
//            (2) 스큐가 같은 쪽으로 움직였는가 (상승 예상이면 콜 쪽 = skew 상승, 하락이면 풋 쪽)
// 이벤트 표시: 가장 가까운 만기(21일 안) IV가 30일 IV보다 25% 넘게 높으면 실적 같은 이벤트로 본다
//
// 옵션체인 공급자를 2026-12-16에 바꿔서, 그날을 넘는 하루 변화는 쓰지 않는다
// (같은 공급자 안의 하루 변화만 쓴다. IV 수준은 달라도 변화는 비교할 수 있다)
// ============================================

export const GAP = {
  estN: 20,          // 민감도 추정에 쓰는 하루 변화 수
  estMin: 15,        // 그중 최소 몇 개가 있어야 하는지
  winN: 5,           // 갭을 재는 최근 하루 변화 수
  winMin: 4,
  zMin: 2,           // 후보 문턱
  rsMin: 0.01,       // 확인 1: 베타 감안 상대 수익률 ±1%
  betaMinN: 20,      // 가격 베타에 쓰는 최소 일수익률 수
  eventRatio: 1.25,  // 이벤트: 가장 가까운 만기 IV ÷ 30일 IV
  eventMaxDte: 21,
  providerSwitch: '2026-12-16',
};

const _ols = (xs, ys) => {
  const n = xs.length;
  if (n < 3) return null;
  const mx = xs.reduce((a, b) => a + b, 0) / n, my = ys.reduce((a, b) => a + b, 0) / n;
  let sxx = 0, sxy = 0;
  for (let i = 0; i < n; i++) { sxx += (xs[i] - mx) ** 2; sxy += (xs[i] - mx) * (ys[i] - my); }
  if (!(sxx > 0)) return null;
  const beta = sxy / sxx, alpha = my - beta * mx;
  let ss = 0;
  for (let i = 0; i < n; i++) ss += (ys[i] - alpha - beta * xs[i]) ** 2;
  return { alpha, beta, sigma: Math.sqrt(ss / Math.max(n - 2, 1)) };
};

// 이어진 두 날(사이에 빠진 거래일 없이)의 하루 변화만. dates: 그 구간의 거래일 목록(VIX 날짜)
//   series: [{date, v}] (오름차순), 반환: Map(date → 변화) — date는 뒤쪽 날
function _changes(series, tradingDays) {
  const pos = new Map(tradingDays.map((d, i) => [d, i]));
  const out = new Map();
  for (let i = 1; i < series.length; i++) {
    const a = series[i - 1], b = series[i];
    if (!(a.v != null && b.v != null)) continue;
    const ia = pos.get(a.date), ib = pos.get(b.date);
    if (ia == null || ib == null || ib - ia !== 1) continue;          // 빠진 날이 끼면 버림
    if (a.date < GAP.providerSwitch && b.date >= GAP.providerSwitch) continue;
    out.set(b.date, b.v - a.v);
  }
  return out;
}

// 가격 베타와 최근 5일 상대 수익률 (closes: [{date, close}], spy 같은 모양)
export function relStrength(closes, spy, endDate, n = GAP.winN) {
  const sm = new Map((spy ?? []).map(r => [r.date, r.close]));
  const rows = (closes ?? []).filter(r => r.close > 0 && sm.get(r.date) > 0 && (!endDate || r.date <= endDate));
  if (rows.length < n + 2) return null;
  const xs = [], ys = [];
  for (let i = 1; i < rows.length; i++) {
    xs.push(sm.get(rows[i].date) / sm.get(rows[i - 1].date) - 1);
    ys.push(rows[i].close / rows[i - 1].close - 1);
  }
  const fit = xs.length >= GAP.betaMinN ? _ols(xs, ys) : null;
  const beta = fit ? fit.beta : 1;
  const a = rows[rows.length - 1 - n], b = rows[rows.length - 1];
  const r = b.close / a.close - 1, rm = sm.get(b.date) / sm.get(a.date) - 1;
  return { beta, betaOk: !!fit, ret: r, mkt: rm, rs: r - beta * rm, from: a.date, to: b.date };
}

// 지수 국면 → 'up' | 'down' | null
//   indexGex: 지수 GEX (부호만 씀), ivChg5d: 판단 탭 IV 방향(SPY 30일 IV, 없으면 VIX) 5일 변화율
export function marketSide(indexGex, ivChg5d) {
  if (indexGex == null || ivChg5d == null) return null;
  if (indexGex > 0 && ivChg5d <= 0) return 'up';
  if (indexGex < 0 && ivChg5d > 0) return 'down';
  return null;
}

// 한 종목
//   iv: [{date, iv30, iv_front, front_dte, skew}] (오름차순), vix: [{date, vix}]
export function gapOf(iv, vix, tradingDays) {
  const days = (iv ?? []).filter(r => r.iv30 > 0);
  const dIv = _changes(days.map(r => ({ date: r.date, v: r.iv30 * 100 })), tradingDays);
  const dVx = _changes((vix ?? []).map(r => ({ date: r.date, v: r.vix })), tradingDays);
  const pairs = [...dIv.keys()].filter(d => dVx.has(d)).sort();
  const last = days[days.length - 1] ?? null;
  const base = { days: days.length, pairs: pairs.length, last: last?.date ?? null };
  if (pairs.length < GAP.winMin + GAP.estMin) return { ...base, ready: false };
  const win = pairs.slice(-GAP.winN);
  const est = pairs.slice(0, -GAP.winN).slice(-GAP.estN);
  if (win.length < GAP.winMin || est.length < GAP.estMin) return { ...base, ready: false };
  const fit = _ols(est.map(d => dVx.get(d)), est.map(d => dIv.get(d)));
  if (!fit || !(fit.sigma > 0)) return { ...base, ready: false };
  const sIv = win.reduce((a, d) => a + dIv.get(d), 0);
  const sVx = win.reduce((a, d) => a + dVx.get(d), 0);
  const gap = sIv - fit.beta * sVx;
  const z = gap / (fit.sigma * Math.sqrt(win.length));
  // 스큐 변화: 갭 구간 시작 전날 → 마지막 날
  const startIdx = days.findIndex(r => r.date === win[0]);
  const s0 = startIdx > 0 ? days[startIdx - 1]?.skew : null;
  const s1 = last?.skew;
  const skewChg = (s0 != null && s1 != null) ? s1 - s0 : null;
  const event = !!(last && last.iv_front > 0 && last.front_dte != null && last.front_dte <= GAP.eventMaxDte
    && last.iv_front >= last.iv30 * GAP.eventRatio);
  return {
    ...base, ready: true, beta: fit.beta, sigma: fit.sigma, ivChg: sIv, vixChg: sVx, gap, z,
    from: win[0], to: win[win.length - 1], skewChg, event,
    iv30: last?.iv30 ?? null, ivFront: last?.iv_front ?? null, frontDte: last?.front_dte ?? null,
  };
}

// 전체 스캔
//   ivItems: { SYM: [...] }, vix: [...], closes: { SYM: [{date, close}] }, side: 'up'|'down'|null
//   skip: 지수처럼 뺄 종목
export function gapScan({ ivItems, vix, closes, side, skip = [] }) {
  const tradingDays = (vix ?? []).map(r => r.date).sort();
  const spy = closes?.SPY ?? [];
  const rows = [], notReady = [];
  for (const [sym, iv] of Object.entries(ivItems ?? {})) {
    if (skip.includes(sym)) continue;
    const g = gapOf(iv, vix, tradingDays);
    if (!g.ready) { notReady.push({ symbol: sym, days: g.days, pairs: g.pairs }); continue; }
    if (Math.abs(g.z) < GAP.zMin) continue;
    const gapDir = g.z > 0 ? 'up' : 'down';
    const expect = side === 'up' ? (gapDir === 'up' ? 'up' : 'down')
      : side === 'down' ? (gapDir === 'down' ? 'up' : 'down') : null;
    const rs = relStrength(closes?.[sym], spy, g.to);
    const c1 = expect && rs ? (expect === 'up' ? rs.rs >= GAP.rsMin : rs.rs <= -GAP.rsMin) : null;
    const c2 = expect && g.skewChg != null ? (expect === 'up' ? g.skewChg > 0 : g.skewChg < 0) : null;
    rows.push({ symbol: sym, ...g, gapDir, expect, rs, c1, c2, confirms: (c1 ? 1 : 0) + (c2 ? 1 : 0) });
  }
  rows.sort((a, b) => Math.abs(b.z) - Math.abs(a.z));
  notReady.sort((a, b) => b.pairs - a.pairs || a.symbol.localeCompare(b.symbol));
  const readyCount = Object.keys(ivItems ?? {}).filter(s => !skip.includes(s)).length - notReady.length;
  return { rows, notReady, readyCount, side, tradingDays: tradingDays.length };
}

// ─── 주간 채점 ────────────────────────────────────────────────────
// picks: [{symbol, dir: 'up'|'down'|'range', close, date, sigma5?}]
//   그 주 고정한 날 종가 → 5거래일 뒤 종가. up/down은 SPY 대비 초과 수익 부호, range는 |수익| ≤ 1σ(5일)
export function scorePicks(picks, closes, n = GAP.winN) {
  const spy = closes?.SPY ?? [];
  const out = [];
  let done = 0, hits = 0, excessSum = 0, dirN = 0;
  for (const p of picks ?? []) {
    const rows = (closes?.[p.symbol] ?? []).filter(r => r.date >= p.date);
    const sRows = spy.filter(r => r.date >= p.date);
    if (rows.length < n + 1 || sRows.length < n + 1 || rows[0].date !== p.date) { out.push({ ...p, done: false }); continue; }
    const end = rows[n], sEnd = sRows.find(r => r.date === end.date);
    const s0 = sRows.find(r => r.date === p.date);
    if (!sEnd || !s0) { out.push({ ...p, done: false }); continue; }
    const ret = end.close / rows[0].close - 1, mkt = sEnd.close / s0.close - 1;
    const excess = ret - mkt;
    const hit = p.dir === 'up' ? excess > 0 : p.dir === 'down' ? excess < 0
      : p.dir === 'range' ? (p.sigma5 > 0 ? Math.abs(ret) <= p.sigma5 : null) : null;
    done++;
    if (hit != null) hits += hit ? 1 : 0;
    if (p.dir === 'up' || p.dir === 'down') { excessSum += p.dir === 'up' ? excess : -excess; dirN++; }
    out.push({ ...p, done: true, end: end.date, ret, mkt, excess, hit });
  }
  const scored = out.filter(x => x.done && x.hit != null).length;
  return {
    picks: out, done, total: (picks ?? []).length, complete: done === (picks ?? []).length && done > 0,
    hitRate: scored ? hits / scored : null, hits, scored,
    avgEdge: dirN ? excessSum / dirN : null,   // 예상 방향으로 낸 SPY 대비 초과 수익 평균
  };
}
