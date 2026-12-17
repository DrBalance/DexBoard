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
import { calcGreeks } from '../../railway/vanna_analyzer.js';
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

    const hm = heatmapLevels(S, expiries);

    // 옵션 거래 활발도: 그날 거래량(만기별 call_vol+put_vol 합, 계약 수)과 미결제약정 대비 회전율
    let vol = 0, hasVol = false, oiAll = 0;
    for (const e of expiries) {
      if (e.call_vol != null || e.put_vol != null) { hasVol = true; vol += (e.call_vol ?? 0) + (e.put_vol ?? 0); }
      const eo = (e.call_oi ?? 0) + (e.put_oi ?? 0);
      oiAll += eo > 0 ? eo : (e.strikes ?? []).reduce((a, k) => a + (k.call_oi ?? 0) + (k.put_oi ?? 0), 0);
    }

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
      hv_dom: hm.vDom, hv_type: hm.vType, hv_mag: round(hm.vMag), hv_ceil_pct: round(hm.vCeil), hv_floor_pct: round(hm.vFloor),
      opt_prem: round(hm.prem, 3), hm_call_align_prem: round(hm.callAlignPrem, 3), hm_put_align_prem: round(hm.putAlignPrem, 3),
      opt_vol: hasVol ? vol : null, opt_turnover: hasVol && oiAll > 0 ? round(vol / oiAll) : null,
    });
  }
  return rows;
}

// 조회 탭 히트맵을 사이트(railway/dex-lookup.js)와 같은 식으로 다시 계산
//   행사가별 dex   = 콜 델타 × (콜 OI − 풋 OI) × 100 / 1e6
//            vanna = BS 바나 × 순OI × 100 × S / 1e6,  charm = BS 참 × 순OI × 100 / 1e6
//   만기는 다음 장 기준으로 남은 것(DTE 1~60), 행사가는 현재가 ±30%
//
// ① DEX Heatmap '합산' 줄 (만기 가중치 1로 더함)
//   cur : 현재가 표시선 칸(현재가 이상 첫 행사가)의 dex ÷ 줄 최대 |dex| (−1 진한 빨강 ~ +1 진한 녹색)
//   max : 줄 최대 |dex|
//   greenUp/Dn, redUp/Dn : 위·아래로 가장 가까운 진한 녹색(+0.5 이상)·진한 빨강(−0.5 이하) 칸까지 거리(%)
// ② 만기 줄마다의 네모: M(현재가 위 가장 큰 + dex), m(현재가 이하 가장 큰 − dex). 화면 Ql과 같은 규칙
//   callAlign/putAlign : 네모가 가장 많이 겹친 행사가의 만기 수, *_Pct : 현재가에서 그 행사가까지 거리(%)
// ③ 만기별 Strike Heatmap의 D·Van 줄 (가장 가까운 만기 하나, heatmap.js와 같은 규칙)
//   그 만기의 |총 dex| > 1.5 × |총 vanna| 면 DEX 우세: 칸 색 = dex 부호 (VIX 무관)
//   아니면 칸 색 = 바나·참 부호 조합(둘 다 + 녹색 1, 둘 다 아님 빨강 −1, 엇갈림 노랑 0). 화면은 VIX가 오르면
//   녹색과 빨강을 맞바꾸므로 여기선 원래 부호로 적고 채점 때 뒤집는다 (vDom=0인 행만)
//   vType : 현재가 칸(현재가 이하 첫 행사가) 색, vMag : 그 칸 |바나| ÷ 최대 |바나|
//   vCeil / vFloor : 같은 색 덩어리가 끝나고 색이 바뀌는 위·아래 행사가까지 거리(%)
// ④ 베팅 금액 ($M, 블랙숄즈로 어림한 미결제약정 프리미엄)
//   prem : 히트맵 범위(DTE 1~60, ±30%) 전체 콜+풋 프리미엄
//   callAlignPrem / putAlignPrem : 네모가 줄 선 행사가의 콜·풋 프리미엄 (그 범위 모든 만기 합)
export const HM_STRONG = 0.5;

// 옵션 값 (블랙숄즈, 금리 5%) — 미결제약정에 걸린 프리미엄(베팅 금액)을 어림할 때 씀
function ncdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989422804014327 * Math.exp(-x * x / 2);
  const p = d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x >= 0 ? 1 - p : p;
}
export function bsPrice(S, K, dte, iv, r = 0.05) {
  const T = Math.max(dte, 2 / 24) / 365;
  if (!(S > 0 && K > 0 && iv > 0)) return { call: 0, put: 0 };
  const sq = iv * Math.sqrt(T);
  const d1 = (Math.log(S / K) + (r + iv * iv / 2) * T) / sq, d2 = d1 - sq;
  const disc = K * Math.exp(-r * T);
  const call = S * ncdf(d1) - disc * ncdf(d2);
  return { call: Math.max(call, 0), put: Math.max(call - S + disc, 0) };
}

export function siteStrikes(S, e, range = 0.3) {
  const dte = e.dte ?? 0;
  const rows = [];
  for (const s of (e.strikes ?? [])) {
    const K = s.strike;
    if (!(K >= S * (1 - range) && K <= S * (1 + range))) continue;
    const callOI = s.call_oi ?? s.callOI ?? 0, putOI = s.put_oi ?? s.putOI ?? 0;
    if (!(callOI > 0 || putOI > 0)) continue;
    const ivs = [s.call_iv, s.put_iv].filter(v => v > 0);
    const iv = s.avg_iv > 0 ? s.avg_iv : ivs.length ? ivs.reduce((a, b) => a + b, 0) / ivs.length : 0.2;
    const g = calcGreeks(S, K, dte === 0 ? 0.001 : dte, iv);
    if (!g) continue;
    const net = callOI - putOI;
    const px = bsPrice(S, K, dte, iv);
    rows.push({ strike: K, dex: g.delta * net * 100 / 1e6, vanna: g.vanna * net * 100 * S / 1e6, charm: g.charm * net * 100 / 1e6,
      callPrem: callOI * px.call * 100 / 1e6, putPrem: putOI * px.put * 100 / 1e6 });
  }
  return rows.sort((a, b) => a.strike - b.strike);
}

export function heatmapLevels(S, expiries, { minDte = 1, maxDte = 60, range = 0.3, strong = HM_STRONG } = {}) {
  const out = { cur: null, max: null, greenUp: null, greenDn: null, redUp: null, redDn: null,
    expN: 0, callAlign: null, callAlignPct: null, putAlign: null, putAlignPct: null,
    prem: null, callAlignPrem: null, putAlignPrem: null,
    vDom: null, vType: null, vMag: null, vCeil: null, vFloor: null };
  const exps = (expiries ?? []).filter(e => (e.dte ?? -1) >= minDte && e.dte <= maxDte)
    .sort((a, b) => String(a.expiry_date).localeCompare(String(b.expiry_date)));
  const perExp = exps.map(e => siteStrikes(S, e, range)).filter(r => r.length);
  if (!perExp.length) return out;
  out.expN = perExp.length;
  const pct = k => Math.abs(k - S) / S * 100;

  // ① 합산 줄
  const byK = new Map();
  for (const rows of perExp) for (const r of rows) byK.set(r.strike, (byK.get(r.strike) ?? 0) + r.dex);
  const ks = [...byK.keys()].sort((a, b) => a - b);
  const max = Math.max(...ks.map(k => Math.abs(byK.get(k))));
  if (max > 0) {
    out.max = max;
    const curK = ks.find(k => k >= S) ?? ks[ks.length - 1];
    out.cur = byK.get(curK) / max;
    for (const k of ks) {
      if (k <= S) continue;
      const v = byK.get(k) / max;
      if (v >= strong && out.greenUp == null) out.greenUp = pct(k);
      if (v <= -strong && out.redUp == null) out.redUp = pct(k);
    }
    for (const k of [...ks].reverse()) {
      if (k > S) continue;
      const v = byK.get(k) / max;
      if (v >= strong && out.greenDn == null) out.greenDn = pct(k);
      if (v <= -strong && out.redDn == null) out.redDn = pct(k);
    }
  }

  // ② 네모 정렬
  const callCount = new Map(), putCount = new Map();
  for (const rows of perExp) {
    let M = null, m = null;
    for (const r of rows) {
      if (r.dex > 0 && r.strike > S && (M == null || r.dex > M.dex)) M = r;
      if (r.dex < 0 && r.strike <= S && (m == null || Math.abs(r.dex) > Math.abs(m.dex))) m = r;
    }
    if (M) callCount.set(M.strike, (callCount.get(M.strike) ?? 0) + 1);
    if (m) putCount.set(m.strike, (putCount.get(m.strike) ?? 0) + 1);
  }
  const top = mp => [...mp].sort((a, b) => b[1] - a[1] || Math.abs(a[0] - S) - Math.abs(b[0] - S))[0];
  const tc = top(callCount), tp = top(putCount);
  if (tc) { out.callAlign = tc[1]; out.callAlignPct = (tc[0] - S) / S * 100; }
  if (tp) { out.putAlign = tp[1]; out.putAlignPct = (S - tp[0]) / S * 100; }

  // ④ 베팅 금액
  let prem = 0, cap = 0, pap = 0;
  for (const rows of perExp) for (const r of rows) {
    prem += r.callPrem + r.putPrem;
    if (tc && r.strike === tc[0]) cap += r.callPrem;
    if (tp && r.strike === tp[0]) pap += r.putPrem;
  }
  out.prem = prem;
  if (tc) out.callAlignPrem = cap;
  if (tp) out.putAlignPrem = pap;

  // ③ D·Van 줄 (가장 가까운 만기)
  const fr = perExp[0];
  const totDex = fr.reduce((a, r) => a + r.dex, 0), totVan = fr.reduce((a, r) => a + r.vanna, 0);
  const dom = Math.abs(totDex) > Math.abs(totVan) * 1.5;
  const type = r => dom ? (r.dex >= 0 ? 1 : -1)
    : (r.vanna > 0 && r.charm > 0 ? 1 : !(r.vanna > 0) && !(r.charm > 0) ? -1 : 0);
  let si = 0;
  for (let i = 0; i < fr.length; i++) { if (fr[i].strike <= S) si = i; else break; }
  const t0 = type(fr[si]);
  let lo = si, hi = si;
  while (lo > 0 && type(fr[lo - 1]) === t0) lo--;
  while (hi < fr.length - 1 && type(fr[hi + 1]) === t0) hi++;
  const vmax = Math.max(...fr.map(r => Math.abs(r.vanna)));
  out.vDom = dom ? 1 : 0;
  out.vType = t0;
  out.vMag = vmax > 0 ? Math.abs(fr[si].vanna) / vmax : null;
  out.vCeil = hi + 1 < fr.length ? (fr[hi + 1].strike - S) / S * 100 : null;
  out.vFloor = lo - 1 >= 0 ? (S - fr[lo - 1].strike) / S * 100 : null;
  return out;
}

export const COLUMNS = [
  'date', 'symbol', 'close', 'flip', 'flip_side', 'dist_pct', 'band_pct', 'position',
  'gex', 'gross', 'gex_norm', 'atm_iv', 'rv21', 'rv5', 'call_wall', 'put_peak',
  'next_expiry', 'next_share', 'next_neg_share', 'min_dte', 'front_ratio',
  'dex', 'dex_call', 'dex_put', 'vanna1', 'charm1d', 'next_dex', 'next_charm', 'oi_notional',
  'hm_cur', 'hm_max', 'hm_green_up', 'hm_green_dn', 'hm_red_up', 'hm_red_dn',
  'hm_exp_n', 'hm_call_align', 'hm_call_align_pct', 'hm_put_align', 'hm_put_align_pct',
  'hv_dom', 'hv_type', 'hv_mag', 'hv_ceil_pct', 'hv_floor_pct',
  'opt_prem', 'hm_call_align_prem', 'hm_put_align_prem', 'opt_vol', 'opt_turnover',
];

export function toCsvLine(row, cols = COLUMNS) {
  return cols.map(c => {
    const v = row[c];
    if (v == null) return '';
    const s = String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }).join(',');
}
