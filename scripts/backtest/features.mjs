// ============================================
// features.mjs — 지난 옵션 기록(daily_screener_hist)으로 날짜별 판단 값을 다시 계산
//
// 종목 판단 탭과 같은 계산 엔진(frontend/js/judge-engine.js의 analyze)을 쓴다.
// 현재가는 기록의 spot_price가 아니라 그날 종가(price_indicators)를 쓴다.
//   (spot_price는 등록 시점 값이 남아 있는 경우가 있어 종가와 맞지 않음)
// 주말 날짜 행은 금요일 값이 복사된 것이라 뺀다.
// ============================================

import { analyze, makeContext, buildLegs, exposures, constantMaturityIv } from '../../frontend/js/judge-engine.js';

// 미 동부 17:30 (수집 시각)의 UTC ms. 서머타임은 judge-engine과 같은 규칙으로 본다.
import { isUsDst } from '../../frontend/js/judge-engine.js';
import { bsGreeks } from '../../frontend/js/radar-engine.js';
export function collectMs(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const utcHour = isUsDst(dateStr) ? 21 : 22;  // 17:30 ET = 21:30 UTC(서머타임) / 22:30 UTC
  return Date.UTC(y, m - 1, d, utcHour, 30);
}

export function isWeekend(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return wd === 0 || wd === 6;
}

function rv(closes, n) {
  const c = closes.filter(v => v > 0);
  if (c.length < n + 1) return null;
  const tail = c.slice(-(n + 1));
  const r = [];
  for (let i = 1; i < tail.length; i++) r.push(Math.log(tail[i] / tail[i - 1]));
  const mean = r.reduce((a, b) => a + b, 0) / r.length;
  const v = r.reduce((a, b) => a + (b - mean) ** 2, 0) / (r.length - 1);
  return Math.sqrt(v) * Math.sqrt(252);
}

const round = (x, d = 4) => (x == null || !Number.isFinite(x)) ? null : Math.round(x * 10 ** d) / 10 ** d;

// historyByDate: { 'YYYY-MM-DD': { symbol, expiries: [...] } }  (한 종목)
// closes: [{date, close}] 오름차순
// 반환: 날짜별 판단 값 행 배열
export function featureRows(symbol, historyByDate, closes) {
  const closeIdx = new Map(closes.map((c, i) => [c.date, i]));
  const rows = [];
  for (const date of Object.keys(historyByDate).sort()) {
    if (isWeekend(date)) continue;
    const i = closeIdx.get(date);
    if (i == null) continue;
    const S = closes[i].close;
    const expiries = historyByDate[date].expiries ?? [];
    if (!(S > 0) || !expiries.length) continue;
    const past = closes.slice(Math.max(0, i - 30), i + 1).map(c => c.close);
    const nowMs = collectMs(date);
    const ctx = { ...makeContext({ nowMs, today: date, vixNow: null, vixHist: [] }), closes: past };
    let m;
    try { m = analyze({ symbol, spot_price: S, expiries }, ctx); } catch (_) { m = null; }
    if (!m) continue;

    // 다음 만기에 사라지는 음(−)의 감마 비중: 전체 GEX가 음수일 때만 의미
    const legs = buildLegs(expiries, nowMs);
    const nextLegs = legs.filter(l => l.expiry === m.nextExpiry);
    const nextGex = nextLegs.length ? exposures(S, nextLegs).gex : null;
    const nextNegShare = (m.gex < 0 && nextGex != null) ? nextGex / m.gex : null;

    // 델타 쪽 값 (모두 백만 달러, 주식 1주 = S달러 기준)
    //   dex      : 미결제약정 델타 합 (콜 +, 풋 −) — 종목 판단 탭의 DEX와 같음
    //   dex_call / dex_put : 콜·풋 따로
    //   딜러 옵션 델타(콜 롱·풋 숏 가정) = dex_call − dex_put, 헤지는 그 반대
    //   next_dex / next_charm : 다음 만기에 걸린 델타와 하루 참 흐름
    //   oi_notional : 전체 미결제약정 × 100주 × S (크기 맞춤용)
    const callEx = exposures(S, legs.filter(l => !l.put));
    const putEx  = exposures(S, legs.filter(l => l.put));
    const nextEx = nextLegs.length ? exposures(S, nextLegs) : null;
    const oiNotional = legs.reduce((a, l) => a + l.oi, 0) * 100 * S / 1e6;

    // 앞쪽 만기 IV ÷ 30일 IV (1보다 크게 튀면 실적 같은 일정이 앞에 있을 가능성)
    const front = expiries.filter(e => e.atm_iv > 0.05 && e.dte >= 3).sort((a, b) => a.dte - b.dte)[0];
    const iv30 = constantMaturityIv(expiries, 30);
    const frontRatio = (front && iv30) ? front.atm_iv / iv30 : null;

    const hm = heatmapLevels(S, legs);

    rows.push({
      date, symbol, close: round(S, 4),
      flip: round(m.flip, 4), flip_side: m.flipSide, dist_pct: round(m.distPct), band_pct: round(m.bandPct),
      position: m.position,
      gex: round(m.gex, 3), gross: round(m.gross, 3), gex_norm: round(m.gexNorm),
      atm_iv: round(m.atmIv), rv21: round(m.rv), rv5: round(rv(past, 5)),
      call_wall: m.callWall, put_peak: m.putPeak,
      next_expiry: m.nextExpiry, next_share: round(m.nextShare), next_neg_share: round(nextNegShare),
      min_dte: m.minDte, front_ratio: round(frontRatio),
      dex: round(m.dex, 3), dex_call: round(callEx.dex, 3), dex_put: round(putEx.dex, 3),
      vanna1: round(m.vanna1, 3), charm1d: round(m.charm1d, 3),
      next_dex: round(nextEx?.dex, 3), next_charm: round(nextEx?.charm1d, 3),
      oi_notional: round(oiNotional, 3),
      hm_cur: round(hm.cur), hm_max: round(hm.max, 3),
      hm_green_up: round(hm.greenUp), hm_green_dn: round(hm.greenDn),
      hm_red_up: round(hm.redUp), hm_red_dn: round(hm.redDn),
      hm_exp_n: hm.expN, hm_call_align: hm.callAlign, hm_call_align_pct: round(hm.callAlignPct),
      hm_put_align: hm.putAlign, hm_put_align_pct: round(hm.putAlignPct),
      hv_type: hm.vType, hv_mag: round(hm.vMag), hv_ceil_pct: round(hm.vCeil), hv_floor_pct: round(hm.vFloor),
    });
  }
  return rows;
}

// 조회 탭 DEX 히트맵의 '합산' 줄을 다시 계산 (60일 안 만기, 가중치 1, 현재가 ±30% 행사가)
//   행사가별 DEX(백만 달러) ÷ 그 줄의 최대 |DEX| = 칸의 진하기 (−1 진한 빨강 ~ +1 진한 녹색)
//   cur      : 현재가에 가장 가까운 행사가 칸의 값
//   max      : 그 줄의 최대 |DEX| (백만 달러)
//   green_up / green_dn : 위·아래로 가장 가까운 진한 녹색 칸(+0.5 이상)까지 거리 (% , 없으면 빈칸)
//   red_up   / red_dn   : 같은 방식의 진한 빨강 칸(−0.5 이하)
//   exp_n    : 더한 만기 수
//   call_align / call_align_pct : 만기 줄의 콜 네모(M)가 가장 많이 겹친 행사가의 만기 수와 현재가 위 거리(%)
//   put_align  / put_align_pct  : 풋 네모(m)가 가장 많이 겹친 행사가의 만기 수와 현재가 아래 거리(%)
export const HM_STRONG = 0.5;
const MIN_T_Y = 15 / (365 * 24 * 60);   // judge-engine과 같은 15분
const DAY_Y_ = 1 / 365;
function callDelta(S, K, T, iv) {
  if (T <= 0) return S > K ? 1 : S < K ? 0 : 0.5;
  return bsGreeks(S, K, Math.max(T, MIN_T_Y) * 365, iv).delta;
}
export function heatmapLevels(S, legs, { maxDte = 60, range = 0.3, strong = HM_STRONG } = {}) {
  const out = { cur: null, max: null, greenUp: null, greenDn: null, redUp: null, redDn: null,
    expN: 0, callAlign: null, callAlignPct: null, putAlign: null, putAlignPct: null,
    vType: null, vMag: null, vCeil: null, vFloor: null };
  const byK = new Map();
  const byExp = new Map();   // 만기 → (행사가 → DEX)
  for (const l of legs) {
    if (l.T * 365 > maxDte + 0.5) continue;
    if (l.K < S * (1 - range) || l.K > S * (1 + range)) continue;
    const g = bsGreeks(S, l.K, Math.max(l.T, MIN_T_Y) * 365, l.iv);
    const dOpt = l.put ? g.delta - 1 : g.delta;
    const v = dOpt * l.oi * 100 * S / 1e6;
    byK.set(l.K, (byK.get(l.K) ?? 0) + v);
    const key = l.expiry ?? l.T;
    if (!byExp.has(key)) byExp.set(key, new Map());
    const em = byExp.get(key);
    em.set(l.K, (em.get(l.K) ?? 0) + v);
  }
  if (!byK.size) return out;

  // 만기 줄마다 네모 칸: M(현재가 위 가장 큰 + DEX), m(현재가 이하 가장 큰 − DEX). 화면의 Ql과 같은 규칙
  // 여러 만기의 네모가 같은 행사가에 줄 서 있으면(정렬) 원월물까지 나눠 건 큰 베팅으로 본다
  const callCount = new Map(), putCount = new Map();
  for (const em of byExp.values()) {
    let M = null, mK = null;
    for (const [k, v] of em) {
      if (v > 0 && k > S && (M == null || v > em.get(M))) M = k;
      if (v < 0 && k <= S && (mK == null || v < em.get(mK))) mK = k;
    }
    if (M != null) callCount.set(M, (callCount.get(M) ?? 0) + 1);
    if (mK != null) putCount.set(mK, (putCount.get(mK) ?? 0) + 1);
  }
  out.expN = byExp.size;
  const top = m => [...m].sort((a, b) => b[1] - a[1] || Math.abs(a[0] - S) - Math.abs(b[0] - S))[0];
  const tc = top(callCount), tp = top(putCount);
  if (tc) { out.callAlign = tc[1]; out.callAlignPct = (tc[0] - S) / S * 100; }
  if (tp) { out.putAlign = tp[1]; out.putAlignPct = (S - tp[0]) / S * 100; }

  // 라이브 탭 바나 히트맵(D·Van·D·Chr 마커 줄)을 가장 가까운 만기 하나로 다시 계산
  //   행사가별 바나 흐름(IV 1pt 하락 때 딜러 헤지)과 하루 참 흐름. 부호 조합이 칸 색:
  //   둘 다 + → 녹색(1), 둘 다 − → 빨강(−1), 엇갈림 → 노랑(0)
  //   화면은 VIX가 오르면 부호를 뒤집는다. 뒤집어도 블록 경계는 같아서, 여기선 원래 부호로 적고
  //   채점할 때 그날 IV 방향으로 뒤집는다.
  //   vType : 현재가 칸 색, vMag : 현재가 칸 |바나| ÷ 최대 |바나|
  //   vCeil / vFloor : 현재가가 속한 같은 색 블록이 끝나고 색이 바뀌는 첫 행사가(위·아래)까지 거리(%)
  const frontT = Math.min(...legs.filter(l => l.T > 0).map(l => l.T));
  const vk = new Map();
  for (const l of legs) {
    if (l.T !== frontT) continue;
    if (l.K < S * (1 - range) || l.K > S * (1 + range)) continue;
    const Te = Math.max(l.T, MIN_T_Y);
    const d0 = callDelta(S, l.K, Te, l.iv);
    const van = -l.q * (callDelta(S, l.K, Te, Math.max(l.iv - 0.01, 0.005)) - d0);
    const chr = -l.q * (callDelta(S, l.K, l.T - DAY_Y_, l.iv) - d0);
    const a = vk.get(l.K) ?? { van: 0, chr: 0 };
    a.van += van; a.chr += chr; vk.set(l.K, a);
  }
  if (vk.size) {
    const vks = [...vk.keys()].sort((a, b) => a - b);
    const type = k => { const { van, chr } = vk.get(k); return van > 0 && chr > 0 ? 1 : van <= 0 && chr <= 0 ? -1 : 0; };
    const vmax = Math.max(...vks.map(k => Math.abs(vk.get(k).van)));
    const si = vks.reduce((bi, k, i) => Math.abs(k - S) < Math.abs(vks[bi] - S) ? i : bi, 0);
    const t0 = type(vks[si]);
    let lo = si, hi = si;
    while (lo > 0 && type(vks[lo - 1]) === t0) lo--;
    while (hi < vks.length - 1 && type(vks[hi + 1]) === t0) hi++;
    out.vType = t0;
    out.vMag = vmax > 0 ? Math.abs(vk.get(vks[si]).van) / vmax : null;
    // 블록 밖 첫 행사가(색이 바뀌는 곳)까지. 없으면 빈칸
    out.vCeil = hi + 1 < vks.length ? (vks[hi + 1] - S) / S * 100 : null;
    out.vFloor = lo - 1 >= 0 ? (S - vks[lo - 1]) / S * 100 : null;
  }
  const ks = [...byK.keys()].sort((a, b) => a - b);
  const max = Math.max(...ks.map(k => Math.abs(byK.get(k))));
  if (!(max > 0)) return out;
  out.max = max;
  const near = ks.reduce((a, k) => Math.abs(k - S) < Math.abs(a - S) ? k : a, ks[0]);
  out.cur = byK.get(near) / max;
  const pct = k => Math.abs(k - S) / S * 100;
  for (const k of ks) {
    const v = byK.get(k) / max;
    if (k > S) {
      if (v >= strong && out.greenUp == null) out.greenUp = pct(k);
      if (v <= -strong && out.redUp == null) out.redUp = pct(k);
    }
  }
  for (const k of [...ks].reverse()) {
    const v = byK.get(k) / max;
    if (k <= S) {
      if (v >= strong && out.greenDn == null) out.greenDn = pct(k);
      if (v <= -strong && out.redDn == null) out.redDn = pct(k);
    }
  }
  return out;
}

export const COLUMNS = [
  'date', 'symbol', 'close', 'flip', 'flip_side', 'dist_pct', 'band_pct', 'position',
  'gex', 'gross', 'gex_norm', 'atm_iv', 'rv21', 'rv5', 'call_wall', 'put_peak',
  'next_expiry', 'next_share', 'next_neg_share', 'min_dte', 'front_ratio',
  'dex', 'dex_call', 'dex_put', 'vanna1', 'charm1d', 'next_dex', 'next_charm', 'oi_notional',
  'hm_cur', 'hm_max', 'hm_green_up', 'hm_green_dn', 'hm_red_up', 'hm_red_dn',
  'hm_exp_n', 'hm_call_align', 'hm_call_align_pct', 'hm_put_align', 'hm_put_align_pct',
  'hv_type', 'hv_mag', 'hv_ceil_pct', 'hv_floor_pct',
];

export function toCsvLine(row, cols = COLUMNS) {
  return cols.map(c => {
    const v = row[c];
    if (v == null) return '';
    const s = String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }).join(',');
}
