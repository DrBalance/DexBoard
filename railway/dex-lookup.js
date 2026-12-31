// ============================================
// dex-lookup.js — 일반 종목 옵션 분석 (조회 탭용)
//
// Market 탭이 보는 dex:spy와 같은 모양의 expirations를 아무 종목에 대해 만든다.
//   expirations[expiry] = { strikes:[{strike, dex, gex, vanna, charm, callOI, putOI, ...}],
//                           flip_strike, dte, expiry_type, atm_iv, otm_call_iv, otm_put_iv, iv_skew }
//
// 계산식은 vanna_analyzer.js의 calculateAndStore() 2~5단계와 같다 (필터 → 행사가 합산 →
// BS 그릭스 → 만기별 플립·IV). 저장은 하지 않고 결과만 돌려준다.
// 개별 종목은 LEAPS·먼 행사가까지 체인이 길어서, 화면에 쓸 범위(만기·행사가)만 남긴다.
// ============================================

import { fetchOptionChain } from './option-chain.js';
import { calcGreeks, calcDex, calcLevelDex, parseOption, calcFlipStrike, classifyExpiry } from './vanna_analyzer.js';
import { fetchChartData } from './chart-api.js';

export const LOOKUP_MAX_DTE    = 120;   // Market 탭 그림은 최대 90일까지 본다
export const LOOKUP_STRIKE_PCT = 0.30;  // 현재가 ±30% 행사가만
export const SPREAD_STRIKES    = 5;     // ATM 스프레드: 현재가에 가까운 행사가 몇 개의 중간값

// 정규장 호가인가 (ET 평일 09:35~15:55). 마감 직후·주말 호가는 넓어져서 스프레드 판정에 쓰지 않는다
export function isRegularQuote(ms) {
  if (!(ms > 0)) return false;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date(ms));
  const get = (t) => parts.find((p) => p.type === t)?.value;
  const wd = get('weekday');
  if (wd === 'Sat' || wd === 'Sun') return false;
  const mins = (Number(get('hour')) % 24) * 60 + Number(get('minute'));
  return mins >= 9 * 60 + 35 && mins <= 15 * 60 + 55;
}

const _median = (a) => {
  if (!a.length) return null;
  const v = [...a].sort((x, y) => x - y), m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};

// 미국 주식·ETF 티커 (BRK.B, BF-B 같은 클래스 표기 허용)
export const LOOKUP_SYMBOL_RE = /^[A-Z][A-Z0-9]{0,5}([.\-][A-Z])?$/;

export function normalizeLookupSymbol(raw) {
  const s = String(raw ?? '').trim().toUpperCase();
  return LOOKUP_SYMBOL_RE.test(s) ? s : null;
}

/**
 * 옵션 행 배열 → 만기별 expirations (dex:spy 형식)
 * options: [{ option(OCC), iv, open_interest, volume, ... }]
 */
export function buildExpirations(options, spot, {
  maxDte    = LOOKUP_MAX_DTE,
  strikePct = LOOKUP_STRIKE_PCT,
  quoteMs   = null,   // 체인 전체 갱신 시각 (행마다 시각이 없을 때)
} = {}) {
  if (!(spot > 0)) return {};
  const lo = strikePct != null ? spot * (1 - strikePct) : -Infinity;
  const hi = strikePct != null ? spot * (1 + strikePct) : Infinity;

  // 1. 필터 + 만기·행사가별 합산
  const expiryMap = {};
  for (const o of options ?? []) {
    const parsed = parseOption(o.option ?? '');
    if (!parsed) continue;
    const { strike, dte, type, expiry } = parsed;
    if (dte < 0 || (maxDte != null && dte > maxDte)) continue;
    if (strike < lo || strike > hi) continue;
    if (!(o.iv > 0)) continue;
    const oi  = o.open_interest || 0;
    const vol = o.volume        || 0;
    if (!(oi > 0 || vol > 0)) continue;

    const byStrike = (expiryMap[expiry] ??= {});
    const s = (byStrike[strike] ??= {
      strike, dte, expiry,
      callOI: 0, putOI: 0, callVolume: 0, putVolume: 0,
      iv: 0, ivCount: 0,
      callOpen: 0, putOpen: 0, callIv: 0, callIvN: 0, putIv: 0, putIvN: 0,
      callBid: null, callAsk: null, putBid: null, putAsk: null, offHours: false,
      // 옵션 점검 카드용: 정규장 밖 호가도 남긴다 (화면에서 '정규장 밖'으로 표시)
      qCallBid: null, qCallAsk: null, qPutBid: null, qPutAsk: null, qOff: false,
    });
    const oiEff = oi > 0 ? oi : vol;
    if (type === 'C') { s.callOI += oiEff; s.callVolume += vol; s.callOpen += oi; s.callIv += o.iv; s.callIvN++; }
    else              { s.putOI  += oiEff; s.putVolume  += vol; s.putOpen  += oi; s.putIv  += o.iv; s.putIvN++;  }
    s.iv += o.iv; s.ivCount++;
    // 호가 (시나리오 카드의 ATM 스프레드 기준용)
    //   시각을 알면 정규장 호가만 쓴다 (시각을 모르면 그대로 씀)
    if (o.bid > 0 && o.ask > 0 && o.ask >= o.bid) {
      const qMs = o.quote_ms ?? quoteMs;
      const off = qMs != null && !isRegularQuote(qMs);
      if (off) s.offHours = true;
      else if (type === 'C') { s.callBid = o.bid; s.callAsk = o.ask; } else { s.putBid = o.bid; s.putAsk = o.ask; }
      if (type === 'C') { s.qCallBid = o.bid; s.qCallAsk = o.ask; } else { s.qPutBid = o.bid; s.qPutAsk = o.ask; }
      if (off) s.qOff = true;
    }
  }

  // 2. 그릭스 → strike별 DEX/GEX/Vanna/Charm (calculateAndStore와 같은 식)
  const expirations = {};
  const dteOf = {};
  for (const [expiry, strikeMap] of Object.entries(expiryMap)) {
    const strikes = [];
    dteOf[expiry] = Object.values(strikeMap)[0]?.dte ?? null;
    for (const s of Object.values(strikeMap)) {
      const { strike, dte, callOI, putOI, callVolume, putVolume } = s;
      const iv = s.ivCount > 0 ? s.iv / s.ivCount : 0.20;
      const greeks = calcGreeks(spot, strike, dte === 0 ? 0.001 : dte, iv);
      if (!greeks) continue;
      const netOI = callOI - putOI;
      strikes.push({
        strike, expiry, callOI, putOI, callVolume, putVolume,
        avg_iv: +iv.toFixed(4),
        // 판단 화면용: 실제 미결제약정(거래량 대체 없음)과 콜·풋 IV 따로
        call_oi: s.callOpen, put_oi: s.putOpen,
        call_iv: s.callIvN ? +(s.callIv / s.callIvN).toFixed(4) : null,
        put_iv:  s.putIvN  ? +(s.putIv  / s.putIvN).toFixed(4)  : null,
        // 옵션 점검 카드용 호가 (없으면 null). quote_off = 정규장 밖 호가가 섞임
        call_bid: s.qCallBid, call_ask: s.qCallAsk, put_bid: s.qPutBid, put_ask: s.qPutAsk,
        quote_off: s.qOff,
        dex:       calcDex(greeks.delta, callOI, putOI),
        level_dex: calcLevelDex(greeks.delta, callOI, putOI),
        gex:   netOI * greeks.gamma * 100 * spot / 1e6,
        vanna: greeks.vanna * netOI * 100 * spot / 1e6,
        charm: greeks.charm * netOI * 100 / 1e6,
      });
    }
    if (strikes.length) {
      strikes.sort((a, b) => a.strike - b.strike);
      expirations[expiry] = strikes;
    }
  }

  // 3. 만기별 플립·ATM IV·스큐
  const allExpiries = Object.keys(expirations);
  const r4 = x => (x == null ? null : +x.toFixed(4));
  const avg = a => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
  for (const expiry of allExpiries) {
    const strikes = expirations[expiry];
    const atm = strikes.reduce((best, s) =>
      Math.abs(s.strike - spot) < Math.abs(best.strike - spot) ? s : best, strikes[0]);
    const atmIV = atm?.avg_iv ?? null;
    const band  = spot * 0.05;
    const otmCallIV = avg(strikes.filter(s => s.strike > spot && s.strike <= spot + band).map(s => s.avg_iv).filter(Boolean));
    const otmPutIV  = avg(strikes.filter(s => s.strike < spot && s.strike >= spot - band).map(s => s.avg_iv).filter(Boolean));
    const ivSkew = (atmIV && otmCallIV && otmPutIV) ? (otmCallIV - otmPutIV) / atmIV : null;
    // ATM 스프레드: 현재가에 가까운 행사가 5개의 콜·풋 호가 중간값 (비율·달러 둘 다)
    const raw = Object.values(expiryMap[expiry] ?? {});
    const near = [...raw].sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot)).slice(0, SPREAD_STRIKES);
    const pcts = [], abss = [];
    for (const r of near) for (const [b, a] of [[r.callBid, r.callAsk], [r.putBid, r.putAsk]]) {
      if (b > 0 && a > 0) { pcts.push((a - b) / ((a + b) / 2)); abss.push(a - b); }
    }
    const atmSpread = _median(pcts), atmSpreadAbs = _median(abss);
    const spreadStatus = pcts.length ? 'ok' : near.some(r => r.offHours) ? 'off_hours' : 'none';

    expirations[expiry] = {
      strikes,
      flip_strike: calcFlipStrike(strikes),
      dte:         dteOf[expiry],   // (calculateAndStore는 strikes에 dte가 없어 null로 저장됨 — 여기선 채운다)
      expiry_type: classifyExpiry(expiry, allExpiries),
      atm_iv:      atmIV,
      otm_call_iv: r4(otmCallIV),
      otm_put_iv:  r4(otmPutIV),
      iv_skew:     r4(ivSkew),
      atm_spread_pct: r4(atmSpread),        // ATM 근처 5개 행사가 콜·풋 (매도−매수)/중간가의 중간값
      atm_spread_abs: r4(atmSpreadAbs),     // 같은 호가의 (매도−매수) 달러 중간값
      atm_spread_status: spreadStatus,      // ok | off_hours(정규장 밖 호가라 보류) | none(호가 없음)
    };
  }

  // 만기 오름차순으로 정렬된 객체
  return Object.fromEntries(Object.entries(expirations).sort(([a], [b]) => a.localeCompare(b)));
}

/**
 * 종목 하나를 조회해 조회 탭 응답을 만든다.
 * 실패는 { ok:false, status, reason, error } 로 돌려준다 (throw 하지 않음).
 */
// 일별 종가 (판단 화면의 21일 실현변동성용). 실패하면 null — 조회 자체는 막지 않는다.
export const LOOKUP_CLOSE_DAYS = 45;
// 1년 실현변동성용 종가 개수 (수익률 252개 = 종가 253개). 숫자 배열로만 따로 보낸다
export const LOOKUP_LONG_CLOSES = 253;
async function defaultFetchCloses(symbol) {
  const d = await fetchChartData(symbol, 'D');
  return (d?.candles ?? []).map(c => ({ date: c.time, close: c.close, volume: c.volume ?? null }));
}

export async function lookupSymbolDex(rawSymbol, { fetchChain = fetchOptionChain, fetchCloses = defaultFetchCloses } = {}) {
  const symbol = normalizeLookupSymbol(rawSymbol);
  if (!symbol) {
    return { ok: false, status: 400, reason: 'bad_symbol', error: '티커 형식이 올바르지 않습니다' };
  }

  let raw;
  try {
    raw = await fetchChain(symbol);
  } catch (e) {
    return { ok: false, status: 502, reason: 'provider_error', symbol, error: e.message };
  }

  const meta    = raw?._meta ?? {};
  const options = raw?.data?.options ?? [];
  const spot    = Number(raw?.data?.current_price);

  if (meta.notCached) {
    return { ok: false, status: 404, reason: 'not_cached', symbol,
      error: `${symbol} 옵션체인이 지금 공급자 캐시에 없습니다. 잠시 뒤 다시 조회해 주세요` };
  }
  if (!options.length || !(spot > 0)) {
    return { ok: false, status: 404, reason: 'no_options', symbol,
      error: `${symbol} 옵션체인을 찾지 못했습니다 (옵션이 없는 종목이거나 티커가 다릅니다)` };
  }

  const expirations = buildExpirations(options, spot, { quoteMs: meta.updatedMs ?? null });
  let closes = null, closes1y = null;
  if (Object.keys(expirations).length && fetchCloses) {
    try {
      const rows = ((await fetchCloses(symbol)) ?? []).filter(r => r?.close > 0 && r.date);
      closes = rows.slice(-LOOKUP_CLOSE_DAYS);
      if (!closes.length) closes = null;
      closes1y = rows.slice(-LOOKUP_LONG_CLOSES).map(r => r.close);
      if (!closes1y.length) closes1y = null;
    } catch { closes = null; closes1y = null; }
  }
  if (!Object.keys(expirations).length) {
    return { ok: false, status: 404, reason: 'no_options', symbol,
      error: `${symbol} 미결제약정이 있는 ${LOOKUP_MAX_DTE}일 이내 옵션이 없습니다` };
  }

  return {
    ok: true,
    status: 200,
    symbol,
    spot,
    updated_at:      new Date().toISOString(),
    data_updated_at: meta.updatedMs ? new Date(meta.updatedMs).toISOString() : null,
    provider:        meta.provider ?? null,
    max_dte:         LOOKUP_MAX_DTE,
    strike_pct:      LOOKUP_STRIKE_PCT,
    expirations,
    closes,
    closes_1y: closes1y,   // 최근 1년 종가 숫자만 (1년 실현변동성용)
  };
}
