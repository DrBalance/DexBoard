// ============================================
// spx-chain.js — 판단 탭 지수 GEX용 SPX 옵션체인
//
// 판단 탭은 SPY 체인만으로 지수 국면을 봤는데, 지수 옵션 거래는 SPX가 훨씬 크고
// JPM 칼라 같은 큰 포지션도 SPX에만 있다. 그래서 SPX 체인을 하루 한 번(스크리너
// 수집 직후)과 서버 시작 때 받아 KV chain:spx에 저장한다.
// 프런트(judge-engine.combineIndexChains)가 SPX 행사가·미결제약정을 SPY 단위로
// 바꿔(행사가 ÷ ratio, OI × ratio) SPY 체인과 합친다.
//
// 저장 형태 (KV chain:spx):
//   { date, updated_at, data_updated_ms, spx_spot, spy_spot, ratio, spx_spot_source,
//     expiries: [{ expiry_date, dte, expiry_type, atm_iv,
//                  strikes: [{ strike, call_iv, put_iv, avg_iv, call_oi, put_oi }] }] }
//
// 크레딧: Marketdata cached 모드는 호출당 1크레딧. SPX 1회 + SPY 현재가 확인 1회.
// cached 모드에 SPX가 없으면(204) 저장하지 않는다. live 모드로 자동 전환하지 않는다
// (계약당 1크레딧이라 SPX는 수만 크레딧).
// ============================================

import { fetchOptionChain } from './option-chain.js';
import { aggregateByExpiry, expiryCloseMs, parseOption, getTodayET, kvPut } from './vanna_analyzer.js';

export const SPX_KV_KEY = 'chain:spx';
export const SPX_DTE = '0-62';            // SPY 판단 데이터(0~60DTE)와 맞춤
export const SPX_STRIKE_RANGE = 0.20;     // 현재가 ±20% 행사가만 저장 (판단 탭 스윕은 ±12%)
const RATIO_MIN = 9, RATIO_MAX = 11;      // SPX ÷ SPY 정상 범위 (약 10.0)

// 풋콜 패리티로 기초자산 가격 추정: 가장 가까운 만기에서 |콜 − 풋|이 가장 작은 행사가 K → S ≈ K + C − P
// 지수 체인에 underlyingPrice가 비어 있을 때만 쓴다.
export function impliedSpotFromParity(options, nowMs = Date.now()) {
  const byExp = new Map();
  for (const o of options ?? []) {
    const p = parseOption(o.option ?? '');
    if (!p || !(o.theo > 0)) continue;
    if (expiryCloseMs(p.expiry) <= nowMs) continue;
    let m = byExp.get(p.expiry);
    if (!m) { m = new Map(); byExp.set(p.expiry, m); }
    let s = m.get(p.strike);
    if (!s) { s = {}; m.set(p.strike, s); }
    if (p.type === 'C') s.c = o.theo; else s.p = o.theo;
  }
  const exps = [...byExp.keys()].sort();
  for (const e of exps) {
    let best = null;
    for (const [K, s] of byExp.get(e)) {
      if (!(s.c > 0 && s.p > 0)) continue;
      const d = Math.abs(s.c - s.p);
      if (!best || d < best.d) best = { K, d, S: K + s.c - s.p };
    }
    if (best) return best.S;
  }
  return null;
}

// 공급자 응답 → 저장 형태. 순수 함수 (테스트용)
export function buildSpxPayload(options, spxSpot, spySpot, { nowMs = Date.now(), date = null, range = SPX_STRIKE_RANGE } = {}) {
  if (!(spxSpot > 0) || !(spySpot > 0)) throw new Error('SPX/SPY 현재가 없음');
  const ratio = spxSpot / spySpot;
  if (!(ratio > RATIO_MIN && ratio < RATIO_MAX)) {
    throw new Error(`SPX÷SPY 비율 이상 ${ratio.toFixed(3)} (SPX ${spxSpot}, SPY ${spySpot})`);
  }
  // 0DTE부터. 이미 마감된 만기는 뺀다 (장 마감 뒤 수집 시 당일 만기)
  const rows = aggregateByExpiry(options, spxSpot, { minDte: 0 })
    .filter(r => expiryCloseMs(r.expiry_date) > nowMs);
  const lo = spxSpot * (1 - range), hi = spxSpot * (1 + range);
  const expiries = rows.map(r => ({
    expiry_date: r.expiry_date,
    dte:         r.dte,
    expiry_type: r.expiry_type,
    atm_iv:      r.atm_iv,
    strikes: (r._strikeRows ?? [])
      .filter(s => s.strike >= lo && s.strike <= hi && ((s.call_oi ?? 0) > 0 || (s.put_oi ?? 0) > 0))
      .map(s => ({
        strike:  s.strike,
        call_iv: s.call_iv ?? null,
        put_iv:  s.put_iv  ?? null,
        avg_iv:  s.avg_iv  ?? null,
        call_oi: s.call_oi ?? 0,
        put_oi:  s.put_oi  ?? 0,
      })),
  })).filter(e => e.strikes.length);
  if (!expiries.length) throw new Error('SPX: 유효한 만기 없음');
  return {
    date: date ?? getTodayET(),
    spx_spot: +spxSpot.toFixed(2),
    spy_spot: +spySpot.toFixed(2),
    ratio: +ratio.toFixed(5),
    expiries,
  };
}

// 수집 + KV 저장. 실패해도 다른 작업에 영향 없도록 호출부에서 catch
export async function collectSpxChain() {
  const t0 = Date.now();
  // SPY는 현재가만 필요하므로 가까운 만기·행사가 2개만 요청 (같은 시점의 비율을 얻기 위해 함께 받음)
  const [spx, spy] = await Promise.all([
    fetchOptionChain('SPX', { dte: SPX_DTE, minOpenInterest: 1 }),
    fetchOptionChain('SPY', { dte: '0-7', strikeLimit: 2 }),
  ]);
  const opts = spx?.data?.options ?? [];
  if (spx?._meta?.notCached) throw new Error('SPX가 공급자 캐시에 없음 (cached 모드). 저장하지 않음');
  if (!opts.length) throw new Error('SPX 옵션 데이터 없음');

  let spxSpot = spx?.data?.current_price ?? null;
  let spotSource = 'underlying';
  if (!(spxSpot > 0)) { spxSpot = impliedSpotFromParity(opts); spotSource = 'parity'; }
  const spySpot = spy?.data?.current_price ?? null;

  const payload = buildSpxPayload(opts, spxSpot, spySpot);
  payload.updated_at = new Date().toISOString();
  payload.data_updated_ms = spx?._meta?.updatedMs ?? null;
  payload.spx_spot_source = spotSource;
  await kvPut(SPX_KV_KEY, payload);

  const nStrikes = payload.expiries.reduce((s, e) => s + e.strikes.length, 0);
  console.log(`[spx-chain] 저장 — 만기 ${payload.expiries.length}개, 행사가 ${nStrikes}개, SPX ${payload.spx_spot} / SPY ${payload.spy_spot} = ${payload.ratio} (${spotSource}), ${Date.now() - t0}ms`);
  return { ok: true, expiries: payload.expiries.length, strikes: nStrikes, ratio: payload.ratio };
}
