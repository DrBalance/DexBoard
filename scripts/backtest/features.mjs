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
    });
  }
  return rows;
}

export const COLUMNS = [
  'date', 'symbol', 'close', 'flip', 'flip_side', 'dist_pct', 'band_pct', 'position',
  'gex', 'gross', 'gex_norm', 'atm_iv', 'rv21', 'rv5', 'call_wall', 'put_peak',
  'next_expiry', 'next_share', 'next_neg_share', 'min_dte', 'front_ratio',
  'dex', 'dex_call', 'dex_put', 'vanna1', 'charm1d', 'next_dex', 'next_charm', 'oi_notional',
];

export function toCsvLine(row, cols = COLUMNS) {
  return cols.map(c => {
    const v = row[c];
    if (v == null) return '';
    const s = String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }).join(',');
}
