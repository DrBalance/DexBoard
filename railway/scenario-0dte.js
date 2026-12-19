// ─────────────────────────────────────────────────────────────────
// scenario-0dte.js — SPY 0DTE 베팅 시나리오 카드 (순수 계산, 입출력 없음)
//
// 규칙 (2026-12-19 원장님 확인)
//   1. 범위: 09:35 ET에 0DTE ATM IV × √(남은 거래시간)으로 1σ를 고정한다.
//      남은 시간은 거래시간 기준 (1년 = 252일 × 6.5시간). IV 12%면 장 시작 때 약 0.76%.
//   2. 위·아래 목표: 범위 안에서 |바나 × 순OI|가 가장 큰 행사가를 현재가 위·아래로 하나씩.
//      VIX가 빠지면 위 목표, 오르면 아래 목표.
//   3. 오후 피닝 (13:00 ET 이후): 남은 범위 안에서 양감마가 가장 큰 행사가.
//      현재가 근처가 음감마면 "피닝 없음".
//   4. 기본 = 딜러가 콜을 사고 풋을 판 쪽 (앱 전체의 부호: 순OI = 콜OI − 풋OI).
//      대체 = 반대 포지션이라 VIX가 빠져도 가격이 아래 목표로 눌린다.
//   5. 전환·청산: VIX가 15분 동안 0.3 이상 빠졌는데 SPY가 오르지 않으면 대체로 (상승 쪽은 거울).
//      들고 있는 방향과 반대 신호가 나오면 그게 청산 신호다.
//   6. 채점: 첫 진입 방향의 목표 도달 여부·시각, 전환 시각, 전환 뒤 남은 움직임.
//
// 바나는 표준식 dΔ/dσ = −φ(d1)·d2/σ 를 쓴다 (vanna_analyzer.calcGreeks의 vanna와 부호가 반대).
// 그릭스는 실제 남은 시간으로 계산한다 (vanna_analyzer는 0DTE의 T를 2시간에 묶어 둠).
// ─────────────────────────────────────────────────────────────────

export const S0 = {
  fixMin:   9 * 60 + 35,   // 카드 고정 09:35 ET
  pinMin:   13 * 60,       // 오후 피닝 13:00 ET
  closeMin: 16 * 60,       // 정규장 마감
  slopeMin: 15,            // VIX 기울기 창 (분)
  vixTh:    0.3,           // VIX 15분 변화 기준 (포인트)
  minLeftMin: 5,           // 남은 시간 하한 (분) — 마감 직전 감마 폭주 방지
  nearPinPct: 0.25,        // "현재가 근처" = 남은 1σ의 ±25%
};

const YEAR_HOURS = 252 * 6.5;
const SQ2PI = Math.sqrt(2 * Math.PI);
const npdf = x => Math.exp(-x * x / 2) / SQ2PI;

// 남은 기간 (년, 거래시간 기준)
export function yearsLeft(nowMs, closeMs) {
  const ms = Math.max((closeMs ?? 0) - (nowMs ?? 0), S0.minLeftMin * 60_000);
  return ms / 3_600_000 / YEAR_HOURS;
}

// 이자율 0 (하루짜리). vanna: IV 1.00 변할 때 델타 변화. gamma: 1달러 변할 때 델타 변화
export function greeksAt(S, K, T, iv) {
  if (!(S > 0 && K > 0 && T > 0 && iv > 0)) return null;
  const sq = iv * Math.sqrt(T);
  const d1 = (Math.log(S / K) + 0.5 * iv * iv * T) / sq;
  const d2 = d1 - sq;
  const phi = npdf(d1);
  return { d1, d2, vanna: -phi * d2 / iv, gamma: phi / (S * sq) };
}

// 같은 행사가 행 합치기: [{strike, callOI, putOI, iv}] → Map
function _byStrike(strikes) {
  const m = new Map();
  for (const s of strikes ?? []) {
    const k = Number(s.strike);
    if (!(k > 0)) continue;
    const r = m.get(k) ?? { strike: k, callOI: 0, putOI: 0, ivSum: 0, ivN: 0 };
    r.callOI += s.callOI ?? s.call_oi ?? 0;
    r.putOI  += s.putOI  ?? s.put_oi  ?? 0;
    const iv = s.iv ?? s.avg_iv;
    if (iv > 0) { r.ivSum += iv; r.ivN++; }
    m.set(k, r);
  }
  return [...m.values()].map(r => ({ strike: r.strike, netOI: r.callOI - r.putOI,
    oi: r.callOI + r.putOI, iv: r.ivN ? r.ivSum / r.ivN : null }))
    .sort((a, b) => a.strike - b.strike);
}

// ATM IV: 현재가에 가장 가까운 행사가의 IV
export function atmIvOf(strikes, spot) {
  let best = null;
  for (const r of _byStrike(strikes)) {
    if (!(r.iv > 0)) continue;
    if (!best || Math.abs(r.strike - spot) < Math.abs(best.strike - spot)) best = r;
  }
  return best?.iv ?? null;
}

export function bandAt(spot, atmIv, nowMs, closeMs) {
  if (!(spot > 0 && atmIv > 0)) return null;
  const sigmaPct = atmIv * Math.sqrt(yearsLeft(nowMs, closeMs));
  return { sigmaPct, lo: spot * (1 - sigmaPct), hi: spot * (1 + sigmaPct), width: spot * sigmaPct };
}

// 행사가별 흐름 (범위 안)
//   vannaM: IV가 1pt(0.01) 빠질 때 딜러 매수 금액 ($M). 양수 = 매수
//   gexM:   가격이 1% 오를 때 딜러 헤지 금액 ($M). 양수 = 양감마 (오르면 팔고 내리면 삼)
export function strikeFlows(strikes, spot, atmIv, nowMs, closeMs, band = null) {
  const T = yearsLeft(nowMs, closeMs);
  const b = band ?? bandAt(spot, atmIv, nowMs, closeMs);
  if (!b) return [];
  const out = [];
  for (const r of _byStrike(strikes)) {
    if (r.strike < b.lo || r.strike > b.hi) continue;
    const g = greeksAt(spot, r.strike, T, r.iv > 0 ? r.iv : atmIv);
    if (!g) continue;
    // 딜러 옵션 델타 변화 = 순OI × 100 × vanna × dσ. dσ = −0.01 이면 딜러는 그만큼 되산다
    const vannaM = r.netOI * 100 * g.vanna * 0.01 * spot / 1e6;
    const gexM   = r.netOI * 100 * g.gamma * spot * spot * 0.01 / 1e6;
    out.push({ strike: r.strike, netOI: r.netOI, oi: r.oi, vannaM, gexM });
  }
  return out;
}

function _maxAbs(rows, key) {
  let best = null;
  for (const r of rows) if (!best || Math.abs(r[key]) > Math.abs(best[key])) best = r;
  return best;
}

// 피닝 후보: 남은 범위 안 양감마 최대 행사가. 현재가 근처 감마 합이 음수면 피닝 없음
export function pinPick(strikes, spot, atmIv, nowMs, closeMs) {
  const band = bandAt(spot, atmIv, nowMs, closeMs);
  if (!band) return null;
  const rows = strikeFlows(strikes, spot, atmIv, nowMs, closeMs, band);
  const near = rows.filter(r => Math.abs(r.strike - spot) <= band.width * S0.nearPinPct);
  const nearGexM = near.reduce((a, r) => a + r.gexM, 0);
  let pin = null;
  for (const r of rows) if (r.gexM > 0 && (!pin || r.gexM > pin.gexM)) pin = r;
  const noPin = !pin || nearGexM < 0;
  return { strike: noPin ? null : pin.strike, gexM: noPin ? null : +pin.gexM.toFixed(2),
    nearGexM: +nearGexM.toFixed(2), noPin, band: { lo: +band.lo.toFixed(2), hi: +band.hi.toFixed(2) } };
}

// 09:35 카드
//   strikes: [{strike, callOI, putOI, iv}] (0DTE), spot: 그때 SPY
export function buildCard({ strikes, spot, atmIv = null, nowMs, closeMs, date, expiry }) {
  const iv = atmIv > 0 ? atmIv : atmIvOf(strikes, spot);
  const band = bandAt(spot, iv, nowMs, closeMs);
  if (!band) return null;
  const rows = strikeFlows(strikes, spot, iv, nowMs, closeMs, band);
  const up = _maxAbs(rows.filter(r => r.strike > spot), 'vannaM');
  const dn = _maxAbs(rows.filter(r => r.strike < spot), 'vannaM');
  const tgt = r => r ? { strike: r.strike, vannaM: +r.vannaM.toFixed(2), netOI: r.netOI } : null;
  return {
    date, expiry,
    fixedAt: new Date(nowMs).toISOString(),
    spot0: +spot.toFixed(2),
    atmIv: +iv.toFixed(4),
    sigmaPct: +band.sigmaPct.toFixed(5),
    band: { lo: +band.lo.toFixed(2), hi: +band.hi.toFixed(2) },
    upper: tgt(up),
    lower: tgt(dn),
    pinOpen: pinPick(strikes, spot, iv, nowMs, closeMs),
    rules: { vixTh: S0.vixTh, slopeMin: S0.slopeMin, pinAt: '13:00' },
  };
}

// 시계열 [{ts, spy, vix}] 에서 지금과 slopeMin분 전의 변화. 그만큼 이력이 없으면 null
export function slopeAt(series, nowMs, minutes = S0.slopeMin) {
  const pts = (series ?? []).map(p => ({ t: Date.parse(p.ts), spy: p.spy, vix: p.vix }))
    .filter(p => p.t <= nowMs && p.spy > 0 && p.vix > 0).sort((a, b) => a.t - b.t);
  if (pts.length < 2) return null;
  const last = pts[pts.length - 1];
  if (nowMs - last.t > 5 * 60_000) return null;          // 5분 넘게 끊긴 값은 쓰지 않음
  const cut = last.t - minutes * 60_000;
  let base = null;
  for (const p of pts) { if (p.t <= cut) base = p; else break; }
  if (!base || cut - base.t > 5 * 60_000) return null;
  return { dVix: +(last.vix - base.vix).toFixed(2), dSpy: +(last.spy - base.spy).toFixed(2),
    fromTs: new Date(base.t).toISOString(), toTs: new Date(last.t).toISOString(), spy: last.spy, vix: last.vix };
}

// 신호: VIX 15분 변화가 기준을 넘었을 때만
//   mode 'base' = 가격이 기본 시나리오대로 반응, 'alt' = 반대로 반응 (딜러 포지션 반대)
//   dir = 그 신호가 가리키는 가격 방향 ('up' | 'down')
export function signalOf(slope, th = S0.vixTh) {
  if (!slope) return { mode: null, dir: null, ivDir: null };
  if (slope.dVix <= -th) {
    const alt = slope.dSpy <= 0;
    return { ivDir: 'down', mode: alt ? 'alt' : 'base', dir: alt ? 'down' : 'up' };
  }
  if (slope.dVix >= th) {
    const alt = slope.dSpy >= 0;
    return { ivDir: 'up', mode: alt ? 'alt' : 'base', dir: alt ? 'up' : 'down' };
  }
  return { mode: null, dir: null, ivDir: null };
}

export function initState() {
  return { entry: null, hit: null, switch: null, pin13: null,
    hi: null, lo: null, seg: null, switchSeg: null, log: [] };
}

const _ext = (seg, px) => seg ? { hi: Math.max(seg.hi, px), lo: Math.min(seg.lo, px) } : { hi: px, lo: px };

// 1분마다 한 번. pt = {ts, spy}, sig = signalOf(...)
export function stepState(st, card, pt, sig) {
  const s = { ...st, log: [...(st.log ?? [])] };
  const px = pt.spy;
  if (!(px > 0)) return s;
  s.hi = s.hi == null ? px : Math.max(s.hi, px);
  s.lo = s.lo == null ? px : Math.min(s.lo, px);

  if (sig?.dir) {
    const prev = s.log[s.log.length - 1];
    if (!prev || prev.dir !== sig.dir || prev.mode !== sig.mode) {
      s.log.push({ ts: pt.ts, mode: sig.mode, dir: sig.dir, spy: px });
      if (s.log.length > 30) s.log = s.log.slice(-30);
    }
  }

  // 첫 진입: 첫 신호 (기본이든 대체든)
  if (!s.entry && sig?.dir) {
    s.entry = { ts: pt.ts, mode: sig.mode, dir: sig.dir, spy: px };
    s.seg = { hi: px, lo: px };
    return s;
  }
  if (!s.entry) return s;

  if (!s.switch) {
    s.seg = _ext(s.seg, px);
    // 목표 도달
    const t = s.entry.dir === 'up' ? card?.upper?.strike : card?.lower?.strike;
    if (!s.hit && t != null && (s.entry.dir === 'up' ? px >= t : px <= t)) {
      s.hit = { ts: pt.ts, spy: px, strike: t };
    }
    // 반대 신호 = 전환·청산
    if (sig?.dir && sig.dir !== s.entry.dir) {
      s.switch = { ts: pt.ts, mode: sig.mode, dir: sig.dir, spy: px,
        kind: sig.mode === 'alt' ? 'alt' : 'vixTurn' };
      s.switchSeg = { hi: px, lo: px };
    }
  } else {
    s.switchSeg = _ext(s.switchSeg, px);
  }
  return s;
}

// 장 마감 뒤 채점
export function scoreDay(st, card, closeSpy) {
  const e = st.entry, sw = st.switch;
  const fav = (dir, from, seg) => seg ? +(dir === 'up' ? seg.hi - from : from - seg.lo).toFixed(2) : null;
  const signed = (dir, from, to) => (from != null && to != null) ? +((dir === 'up' ? 1 : -1) * (to - from)).toFixed(2) : null;
  return {
    close: closeSpy ?? null,
    hi: st.hi, lo: st.lo,
    entry: e ? { ts: e.ts, mode: e.mode, dir: e.dir, spy: e.spy } : null,
    target: e ? (e.dir === 'up' ? card?.upper?.strike : card?.lower?.strike) ?? null : null,
    hit: e ? !!st.hit : null,
    hitAt: st.hit?.ts ?? null,
    entryMaxFav: e ? fav(e.dir, e.spy, st.seg) : null,
    switchAt: sw?.ts ?? null,
    switchKind: sw?.kind ?? null,
    switchSpy: sw?.spy ?? null,
    afterSwitch: sw ? { dir: sw.dir, maxFav: fav(sw.dir, sw.spy, st.switchSeg), toClose: signed(sw.dir, sw.spy, closeSpy) } : null,
    pin13: st.pin13?.strike ?? null,
    closeVsPin: (st.pin13?.strike != null && closeSpy != null) ? +(closeSpy - st.pin13.strike).toFixed(2) : null,
  };
}

// 정규장 마감 시각 (조기 마감일 13:00 ET)
const EARLY_CLOSE = new Set(['2026-11-27', '2026-12-24', '2027-11-26']);
export function sessionCloseMs(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const nth = (mon, n) => { let c = 0; for (let day = 1; day <= 31; day++) { const dt = new Date(Date.UTC(y, mon, day)); if (dt.getUTCMonth() !== mon) break; if (dt.getUTCDay() === 0 && ++c === n) return day; } return null; };
  const md = m * 100 + d;
  const dst = md >= 300 + nth(2, 2) && md < 1100 + nth(10, 1);
  const etHour = EARLY_CLOSE.has(dateStr) ? 13 : 16;
  return Date.UTC(y, m - 1, d, etHour + (dst ? 4 : 5));
}
