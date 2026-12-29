// ============================================
// screener-engine.js — Railway 전용 스크리너 엔진 v5
//
// 설계 원칙:
//   - vanna_analyzer.js의 검증된 파이프라인 재사용
//     (filterOptionsScreener → aggregateByExpiry → calcGreeks BS 재계산)
//   - 2개월 내 전체 만기(weekly + monthly) 약 8개 대상
//   - Call Wall 감지: 만기별 최대 콜 DEX 스트라이크가 동일 스트라이크에
//     4개 이상 집중 → target_strike / concentration_count / distance_pct 저장
//   - 저장 방식: DELETE + INSERT (종목당 최신 만기 8~9행만 유지)
//   - PRIMARY KEY: (symbol, expiry_date)
//   - watchlist 주 1회 스캔: is_watchlist=FALSE 후보 → Call Wall 통과 시 승격
//     CBOE 요청 간격을 랜덤하게 분산하여 IP 제한 방지
// ============================================

import {
  parseOption,
  filterOptionsScreener,
  aggregateByExpiry,
  classifyExpiry,
  calcGreeks,
  expiryCloseMs,
  SCREENER_MIN_DTE,
} from './vanna_analyzer.js';

import { fetchOptionChain } from './option-chain.js';

const YAHOO_BASE = 'https://query1.finance.yahoo.com/v8/finance/chart';

// ============================================
// 유틸리티
// ============================================
function getTodayET() {
  const nowET = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const y = nowET.getFullYear();
  const m = String(nowET.getMonth() + 1).padStart(2, '0');
  const d = String(nowET.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

// 기본 딜레이 + 랜덤 지터 (CBOE IP 제한 방지)
function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function jitteredDelay(baseMs, jitterMs = 500) {
  return sleep(baseMs + Math.random() * jitterMs);
}

// 종목 사이 대기. CBOE는 IP 차단 방지로 길게, Marketdata는 요청 제한기(option-chain.js)가
// 속도를 맞추므로 짧게. 연속 실패가 이 횟수를 넘으면 스캔/수집을 중단한다.
const MAX_FAIL_STREAK = 15;
function scanPacing() {
  const legacy = (process.env.OPTIONS_PROVIDER || 'marketdata').toLowerCase() === 'cboe';
  return legacy
    ? { base: 3000, jitter: 1500, burstEvery: 10, collectBase: 1200, collectJitter: 500 }
    : { base: 300,  jitter: 300,  burstEvery: 0,  collectBase: 300,  collectJitter: 300 };
}

// ============================================
// 옵션 체인 fetch (공급자는 option-chain.js가 결정)
// ============================================
async function fetchCBOEChain(symbol) {
  return fetchOptionChain(symbol);
}

// ============================================
// Call Wall 계산
//
// aggregateByExpiry 결과(rows[])에서:
//   1. 만기별로 콜 DEX가 가장 큰 스트라이크 1개 추출
//   2. 동일 스트라이크가 몇 개 만기에서 등장하는지 카운팅
//   3. 최다 등장 스트라이크 + 카운트 반환
//   4. concentration_count >= 4 이면 Call Wall로 판정
// ============================================
// ============================================
// Vanna 메트릭 계산
// 현재가 위로 VIX↓ 기준 양의 Vanna가 연속되는 한계점 탐색
// 입력: rows (with _strikeRows), spot
// 출력: vanna_limit, vanna_sum, call_dex_sum, vanna_power, vanna_coverage
// ============================================
function calcVannaMetrics(rows, spot, callWallStrike) {
  if (!rows?.length || !spot) return {};

  // 전체 만기의 _strikeRows를 합산하여 strike별 vanna, call_dex 집계
  const strikeMap = {};
  for (const row of rows) {
    const strikeRows = row._strikeRows;
    if (!strikeRows?.length) continue;
    for (const s of strikeRows) {
      if (s.strike == null) continue;
      if (!strikeMap[s.strike]) strikeMap[s.strike] = { vanna: 0, call_dex: 0 };
      strikeMap[s.strike].vanna += s.vanna ?? 0;
      if (s.strike > spot && (s.call_oi ?? 0) > 0 && (s.call_delta ?? 0) > 0) {
        strikeMap[s.strike].call_dex += (s.call_oi * s.call_delta * 100) / 1e6;
      }
    }
  }

  // 전체 스트라이크 오름차순 정렬
  const allStrikes = Object.entries(strikeMap)
    .map(([strike, v]) => ({ strike: Number(strike), ...v }))
    .sort((a, b) => a.strike - b.strike);

  if (!allStrikes.length) return {};

  // 현재가에 가장 가까운 스트라이크 찾기
  const atmStrike = allStrikes.reduce((best, s) =>
    Math.abs(s.strike - spot) < Math.abs(best.strike - spot) ? s : best
  );
  const atmIdx = allStrikes.indexOf(atmStrike);

  let vannaLimit = null;
  let vannaSum   = 0;

  if (atmStrike.vanna > 0) {
    // 현재가가 초록색(양수) → 위쪽으로 연속 양수 탐색
    for (let i = atmIdx; i < allStrikes.length; i++) {
      if (allStrikes[i].vanna <= 0) break;
      vannaLimit = allStrikes[i].strike;
      vannaSum  += allStrikes[i].vanna;
    }
  } else {
    // 현재가가 빨간색(음수) → 위쪽으로 3칸 확인
    const above3 = allStrikes.slice(atmIdx + 1, atmIdx + 4);
    const redAbove = above3.filter(s => s.vanna <= 0).length;

    if (redAbove >= 3) {
      // 위쪽 3칸 이상 빨간색 → 아래쪽에서 양수 구간 상단 탐색
      for (let i = atmIdx - 1; i >= 0; i--) {
        if (allStrikes[i].vanna <= 0) break;
        vannaLimit = allStrikes[i].strike;
        vannaSum  += allStrikes[i].vanna;
      }
    } else {
      // 위쪽 3칸 미만 빨간색 → 위쪽에서 초록색 구간 상단 탐색
      for (let i = atmIdx + 1; i < allStrikes.length; i++) {
        if (allStrikes[i].vanna <= 0) continue;
        // 초록색 구간 시작점부터 연속 탐색
        for (let j = i; j < allStrikes.length; j++) {
          if (allStrikes[j].vanna <= 0) break;
          vannaLimit = allStrikes[j].strike;
          vannaSum  += allStrikes[j].vanna;
        }
        break;
      }
    }
  }

  if (vannaLimit === null) return {};

  // call_dex_sum: 현재가 -> callWallStrike(콜월) 전체 구간 합산
  let callDexSum = 0;
  const limitStrike = callWallStrike ?? vannaLimit;
  for (const s of allStrikes.filter(s => s.strike > spot)) {
    if (s.strike > limitStrike) break;
    callDexSum += s.call_dex;
  }

  // vanna_coverage: (한계점 - 현재가) / (콜월 - 현재가) x 100
  let vannaCoverage = null;
  if (callWallStrike && callWallStrike > spot) {
    const range = callWallStrike - spot;
    const reach = vannaLimit - spot;
    vannaCoverage = reach >= range
      ? 100
      : +((reach / range) * 100).toFixed(1);
  }

  return {
    vanna_limit:    vannaLimit,
    vanna_sum:      +vannaSum.toFixed(6),
    call_dex_sum:   +callDexSum.toFixed(6),
    vanna_power:    null,
    vanna_coverage: vannaCoverage,
  };
}


function calcCallWall(rows, spot) {
  if (!rows?.length || !spot) return { target_strike: null, concentration_count: 0, distance_pct: null };

  // 만기별 최대 콜 DEX 스트라이크 추출
  // rows[].dex 는 해당 만기 전체 합산값이고,
  // 스트라이크별 콜 DEX는 _strikeRows에 있음
  // 벽 찾기는 level_dex(콜 델타 × 순 OI)로 한다. dex(실제 델타 합)는 현재가 위에서
  // 내가격 풋 때문에 음수가 되어 벽 지표로 쓸 수 없다.
  const peakStrikes = [];
  const peakByExpiry = {};

  for (const row of rows) {
    const strikeRows = row._strikeRows;
    if (!strikeRows?.length) continue;

    let maxDex  = -Infinity;
    let maxStrike = null;

    for (const s of strikeRows) {
      // 히트맵 _stExtractKeyLevels()와 동일: dex > 0 && strike > spot
      if (s.level_dex == null || s.level_dex <= 0 || s.strike <= spot) continue;
      if (s.level_dex > maxDex) {
        maxDex    = s.level_dex;
        maxStrike = s.strike;
      }
    }

    if (maxStrike !== null) {
      peakStrikes.push(maxStrike);
      peakByExpiry[row.expiry_date] = { strike: maxStrike, dex: maxDex };
    }
  }

  if (!peakStrikes.length) return { target_strike: null, concentration_count: 0, distance_pct: null, peakByExpiry: {} };

  // 스트라이크별 등장 횟수 카운팅
  const counts = {};
  for (const s of peakStrikes) {
    counts[s] = (counts[s] ?? 0) + 1;
  }

  // 최다 등장 스트라이크
  let targetStrike = null;
  let maxCount     = 0;
  for (const [strike, count] of Object.entries(counts)) {
    if (count > maxCount) {
      maxCount     = count;
      targetStrike = Number(strike);
    }
  }

  const distancePct = targetStrike
    ? Math.round(((spot - targetStrike) / targetStrike) * 10000) / 100
    : null;

  return {
    target_strike:       targetStrike,
    concentration_count: maxCount,
    distance_pct:        distancePct,
    peakByExpiry,
  };
}

// ============================================
// 다음 먼슬리 만기 탐지
// expiry_type === 'monthly' 기준, DTE > 0인 것 중 가장 가까운 것
// ============================================
function findNextMonthly(rows) {
  return rows
    .filter(r => r.expiry_type === 'monthly' && r.dte > 0)
    .sort((a, b) => a.dte - b.dte)[0] ?? null;
}

// ============================================
// 스퀴즈 계산
//
// 조건 1: 가장 짧은 3개 만기 중 최단 만기 포함 + 2개 이상이
//         target_strike와 일치하는 콜 DEX 고점 보유
// 조건 2: 5DTE 이하 콜 DEX 합산 / 다음 먼슬리 콜 DEX >= 40%
// 조건 3: 12DTE 이하 콜 DEX 합산 / 다음 먼슬리 콜 DEX >= 70%
//
// 각 조건 독립적으로 별표 1개씩 부여 (최대 ★★★)
// ============================================
function calcSqueeze(rows, targetStrike) {
  const flags = [];

  if (!rows?.length || !targetStrike) {
    return { squeeze_stars: 0, squeeze_flags: null };
  }

  // 만기별 최대 콜 DEX 스트라이크 + DEX 값 추출 (DTE 오름차순)
  const sorted = [...rows].sort((a, b) => a.dte - b.dte);
  const expiryPeaks = [];

  for (const row of sorted) {
    const strikeRows = row._strikeRows;
    if (!strikeRows?.length) continue;

    let maxDex = -Infinity;
    let maxStrike = null;
    let maxDexValue = 0;

    for (const s of strikeRows) {
      if (s.level_dex == null || s.level_dex <= 0) continue;
      if (s.level_dex > maxDex) {
        maxDex      = s.level_dex;
        maxStrike   = s.strike;
        maxDexValue = s.level_dex;
      }
    }

    if (maxStrike !== null) {
      expiryPeaks.push({
        expiry_date: row.expiry_date,
        dte:         row.dte,
        peak_strike: maxStrike,
        peak_dex:    maxDexValue,
      });
    }
  }

  if (!expiryPeaks.length) return { squeeze_stars: 0, squeeze_flags: null };

  // 가장 짧은 3개 만기
  const shortest3 = expiryPeaks.slice(0, 3);
  // target_strike와 일치하는 것
  const matchInShortest3 = shortest3.filter(e => e.peak_strike === targetStrike);
  // 최단 만기 포함 여부
  const shortestIncluded = shortest3[0]?.peak_strike === targetStrike;

  // 조건 1
  if (shortestIncluded && matchInShortest3.length >= 2) {
    flags.push(1);
  }

  // 다음 먼슬리 DEX (rows에서 직접 계산)
  const nextMonthlyRow = findNextMonthly(rows);
  if (nextMonthlyRow) {
    const monthlyStrikeRows = nextMonthlyRow._strikeRows ?? [];
    let monthlyPeakDex = 0;
    for (const s of monthlyStrikeRows) {
      if (s.level_dex != null && s.level_dex > monthlyPeakDex) monthlyPeakDex = s.level_dex;
    }

    if (monthlyPeakDex > 0) {
      // 5DTE 이하 DEX 합산
      const dex5 = expiryPeaks
        .filter(e => e.dte <= 5)
        .reduce((sum, e) => sum + e.peak_dex, 0);

      // 12DTE 이하 DEX 합산
      const dex12 = expiryPeaks
        .filter(e => e.dte <= 12)
        .reduce((sum, e) => sum + e.peak_dex, 0);

      // 조건 2
      if (dex5 / monthlyPeakDex >= 0.4) flags.push(2);
      // 조건 3
      if (dex12 / monthlyPeakDex >= 0.7) flags.push(3);
    }
  }

  return {
    squeeze_stars: flags.length,
    squeeze_flags: flags.length ? flags.join(',') : null,
  };
}

// ============================================
// 단일 종목 분석
// vanna_analyzer.js의 collectSymbol 로직을 직접 인라인
// (Railway 환경에서 D1 저장은 별도로 처리)
// ============================================
export async function analyzeSymbol(symbol) {
  const raw = await fetchCBOEChain(symbol);
  const all = raw?.data?.options ?? [];
  if (!all.length) throw new Error(`옵션체인: ${symbol} 옵션 데이터 없음`);

  const spot = raw?.data?.current_price ?? raw?.data?.close ?? null;
  if (!spot) throw new Error(`옵션체인: ${symbol} 현재가 없음`);

  // filterOptionsScreener: DTE 3~60, OI > 0 (기존 지표용). 0~2DTE는 아래에서 따로 집계
  // aggregateByExpiry: 만기별 집계, ivCount 방식, calcGreeks BS 재계산
  const rows = aggregateByExpiry(all, spot);
  if (!rows.length) throw new Error(`${symbol}: 유효한 만기 데이터 없음`);

  // Call Wall 계산 (_strikeRows 사용 전에 먼저 계산)
  const callWall = calcCallWall(rows, spot);

  // 스퀴즈 계산 (_strikeRows 사용 전에 계산)
  const squeeze = calcSqueeze(rows, callWall.target_strike);

  // Vanna 메트릭 계산 (_strikeRows 사용 전에 계산)
  const vannaMetrics = calcVannaMetrics(rows, spot, callWall.target_strike);

  // 근월물(DTE 가장 작은 1개) 제외 후 vannaMetrics 계산 (prune 조건용)
  const rowsSorted    = [...rows].sort((a, b) => (a.dte ?? 999) - (b.dte ?? 999));
  const rowsExNearest = rowsSorted.slice(1);
  const vannaMetricsEx = rowsExNearest.length
    ? calcVannaMetrics(rowsExNearest, spot, callWall.target_strike)
    : {};


  const toDbRow = r => {
    const strikeData = r._strikeRows?.length
      ? JSON.stringify(r._strikeRows.map(s => ({
          strike:     s.strike,
          call_iv:    s.call_iv    ?? null,
          put_iv:     s.put_iv     ?? null,
          avg_iv:     s.avg_iv     ?? null,
          call_delta: s.call_delta ?? null,
          call_oi:    s.call_oi    ?? null,
          put_oi:     s.put_oi     ?? null,
          dex:        s.dex        ?? null,
          level_dex:  s.level_dex  ?? null,
          gex:        s.gex        ?? null,
          vanna:      s.vanna      ?? null,
          charm:      s.charm      ?? null,
        })))
      : null;

    const row = { ...r };
    delete row._strikeRows;
    return {
      expiry_date:         row.expiry_date,
      dte:                 row.dte,
      expiry_type:         row.expiry_type,
      net_gex:             row.gex        != null ? +row.gex.toFixed(6)        : null,
      flip_strike:         row.flip_strike ?? null,
      atm_iv:              row.atm_iv     != null ? +row.atm_iv.toFixed(4)     : null,
      call_oi:             row.call_oi    ?? null,
      put_oi:              row.put_oi     ?? null,
      pcr_oi:              row.pcr_oi     ?? null,
      dex:                 row.dex        != null ? +row.dex.toFixed(6)        : null,
      vanna:               row.vanna      != null ? +row.vanna.toFixed(6)      : null,
      charm:               row.charm      != null ? +row.charm.toFixed(6)      : null,
      call_vol:            row.call_vol   ?? null,
      put_vol:             row.put_vol    ?? null,
      iv_skew:             row.iv_skew    != null ? +row.iv_skew.toFixed(4)   : null,
      otm_call_iv:         row.otm_call_iv != null ? +row.otm_call_iv.toFixed(4) : null,
      otm_put_iv:          row.otm_put_iv  != null ? +row.otm_put_iv.toFixed(4)  : null,
      strike_data:         strikeData,
      peak_call_dex_strike: callWall.peakByExpiry?.[r.expiry_date]?.strike ?? null,
      peak_call_dex_value:  callWall.peakByExpiry?.[r.expiry_date]?.dex    ?? null,
    };
  };
  const dbRows = rows.map(toDbRow);

  // 0~2DTE 근월물: 판단 탭 감마 텀스트럭처 전용.
  // 콜월·스퀴즈·바나 메트릭과 screened_tickers 집계에는 넣지 않는다 (기존 지표 그대로 유지).
  // 이미 마감된 만기(장 마감 뒤 수집한 당일 만기)는 뺀다.
  // Worker는 ?near=1 요청에만 이 행들을 내준다.
  const nowMs = Date.now();
  let nearRows = [];
  try {
    nearRows = aggregateByExpiry(all, spot, { minDte: 0 })
      .filter(r => r.dte < SCREENER_MIN_DTE && expiryCloseMs(r.expiry_date) > nowMs)
      .map(toDbRow);
  } catch (e) {
    console.warn(`[${symbol}] 0~2DTE 집계 실패 (무시):`, e.message);
  }

  // upside: distance_pct 부호 반전 (목표가 > 현재가이면 양수)
  const upside = callWall.distance_pct != null ? -callWall.distance_pct : null;

  return {
    symbol, spot, rows: dbRows, nearRows,
    saveRows: [...nearRows, ...dbRows],   // daily_screener 저장용 (0DTE부터)
    callWall, upside, squeeze, vannaMetrics, vannaMetricsEx,
  };
}

// ============================================
// D1 저장 (DELETE + INSERT 방식)
// 종목당 최신 만기 데이터만 유지
// ============================================
export async function saveSymbolRows(cfWorkerUrl, cronSecret, symbol, rows, updatedAt) {
  if (!rows?.length) return { ok: false, error: 'no rows' };

  try {
    const res = await fetch(`${cfWorkerUrl}/d1/daily-screener`, {
      method:  'POST',
      headers: {
        'Content-Type':  'application/json',
        'x-cron-secret': cronSecret,
      },
      body:   JSON.stringify({ ticker: symbol, rows, updated_at: updatedAt }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`D1 write failed: ${res.status}`);
    return { ok: true, count: rows.length };
  } catch (err) {
    console.error(`[${symbol}] D1 저장 실패:`, err.message);
    return { ok: false, error: err.message };
  }
}

// ============================================
// screened_tickers 집계값 업데이트
// ============================================
export async function updateScreenedTicker(cfWorkerUrl, cronSecret, symbol, spot, callWall, upside, rows, squeeze, vannaMetrics = {}) {
  const totalGex = rows.reduce((s, r) => s + (r.net_gex ?? 0), 0);
  const firstRow = rows[0] ?? {};
  const atmIv    = rows.filter(r => r.atm_iv).reduce((s, r, _, a) => s + r.atm_iv / a.length, 0) || null;
  const nearestFlip = rows.find(r => r.flip_strike)?.flip_strike ?? null;

  try {
    const res = await fetch(`${cfWorkerUrl}/d1/screened-tickers/update`, {
      method:  'POST',
      headers: {
        'Content-Type':  'application/json',
        'x-cron-secret': cronSecret,
      },
      body: JSON.stringify({
        ticker:              symbol,
        spot_price:          spot != null ? Math.round(spot * 100) / 100 : null,
        upside:              upside,
        concentration_count: callWall.concentration_count,
        target_strike:       callWall.target_strike,
        total_gex:           totalGex,
        atm_iv:              atmIv,
        flip_strike:         nearestFlip,
        squeeze_stars:       squeeze?.squeeze_stars ?? 0,
        squeeze_flags:       squeeze?.squeeze_flags ?? null,
        vanna_limit:         vannaMetrics.vanna_limit    ?? null,
        vanna_sum:           vannaMetrics.vanna_sum      ?? null,
        call_dex_sum:        vannaMetrics.call_dex_sum   ?? null,
        vanna_power:         vannaMetrics.vanna_power    ?? null,
        vanna_coverage:      vannaMetrics.vanna_coverage ?? null,
      }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`update failed: ${res.status}`);
    return { ok: true };
  } catch (err) {
    console.error(`[${symbol}] screened_tickers 업데이트 실패:`, err.message);
    return { ok: false, error: err.message };
  }
}


export async function fetchScreenerSymbols(cfWorkerUrl, cronSecret) {
  try {
    const res = await fetch(`${cfWorkerUrl}/api/screener/symbols`, {
      headers: { 'x-cron-secret': cronSecret },
      signal:  AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`symbols fetch failed: ${res.status}`);
    const data = await res.json();
    return data.symbols ?? [];
  } catch (err) {
    console.error('[screener] 심볼 목록 조회 실패:', err.message);
    return [];
  }
}

// ============================================
// 메인 수집 루틴
// watchlist.is_watchlist = TRUE 종목 대상
// 종목당 1200ms + 0~500ms 지터
// ============================================
export async function runScreenerCollection(cfWorkerUrl, cronSecret, symbols, onProgress) {
  const updatedAt = new Date().toISOString();
  const results   = [];
  const errors    = [];

  console.log(`[screener] 수집 시작 — ${symbols.length}개 종목 (${updatedAt})`);

  let collectFailStreak = 0;

  for (let i = 0; i < symbols.length; i++) {
    const sym = typeof symbols[i] === 'string' ? symbols[i] : symbols[i].symbol ?? symbols[i];

    try {
      const { rows, saveRows, callWall, upside, squeeze, spot, vannaMetrics } = await analyzeSymbol(sym);
      const saveResult = await saveSymbolRows(cfWorkerUrl, cronSecret, sym, saveRows ?? rows, updatedAt);

      if (saveResult.ok) {
        // screened_tickers 집계값 업데이트
        await updateScreenedTicker(cfWorkerUrl, cronSecret, sym, spot, callWall, upside, rows, squeeze, vannaMetrics);

        results.push({ symbol: sym, rows: rows.length, callWall });
        console.log(
          `[${sym}] ✓ ${rows.length}개 만기 저장` +
          (callWall.concentration_count >= 4
            ? ` | Call Wall $${callWall.target_strike} (${callWall.concentration_count}개 만기)`
            : '')
        );
      } else {
        throw new Error(saveResult.error);
      }

      collectFailStreak = 0;
    } catch (err) {
      console.error(`[${sym}] 오류:`, err.message);
      errors.push({ symbol: sym, error: err.message });
      collectFailStreak++;
    }

    if (onProgress) {
      onProgress({ done: i + 1, total: symbols.length, errors: errors.length });
    }

    if (collectFailStreak >= MAX_FAIL_STREAK) {
      console.error(`[screener] 연속 ${MAX_FAIL_STREAK}회 실패 — 수집 중단 (공급자/토큰/크레딧 확인)`);
      break;
    }

    // 마지막 종목 이후에는 딜레이 불필요
    if (i < symbols.length - 1) {
      const pace = scanPacing();
      await jitteredDelay(pace.collectBase, pace.collectJitter);
    }
  }

  console.log(`[screener] 수집 완료 — 성공 ${results.length}개, 실패 ${errors.length}개`);

  return {
    ok:        errors.length < results.length || results.length > 0,
    updated_at: updatedAt,
    count:     results.length,
    errors:    errors.length,
    results,
    errorList: errors,
  };
}

// ============================================
// watchlist 후보 스캔 (주 1회)
//
// 전략:
//   - is_watchlist = FALSE 종목만 순회
//   - Call Wall 조건: concentration_count >= 4
//   - 통과 시 → is_watchlist = TRUE로 승격 요청
//   - CBOE 요청 분산:
//       * 기본 간격: 2000ms (일반 스크리너보다 여유있게)
//       * 지터: 0~1000ms 랜덤
//       * 10종목마다 5초 추가 휴식 (버스트 방지)
// ============================================
export async function runWatchlistScan(cfWorkerUrl, cronSecret, onProgress) {
  const errors    = [];
  const promoted  = [];
  const scanned   = [];
  const updatedAt = new Date().toISOString();

  // 스캔 시작 전 is_watchlist 동기화
  try {
    await fetch(`${cfWorkerUrl}/api/watchlist/sync-is-watchlist`, {
      method:  'POST',
      headers: { 'x-cron-secret': cronSecret },
      signal:  AbortSignal.timeout(8000),
    });
  } catch (e) {
    console.warn('[watchlist] is_watchlist 동기화 실패:', e.message);
  }

  // is_watchlist = FALSE 후보 목록 조회 (screened_tickers WATCHLIST 제외 기준)
  let candidates = [];
  try {
    const res = await fetch(`${cfWorkerUrl}/api/watchlist/candidates`, {
      headers: { 'x-cron-secret': cronSecret },
      signal:  AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`candidates fetch failed: ${res.status}`);
    const data = await res.json();
    candidates = data.candidates ?? [];
  } catch (err) {
    console.error('[watchlist] 후보 목록 조회 실패:', err.message);
    return { ok: false, error: err.message };
  }

  if (!candidates.length) {
    console.log('[watchlist] 스캔할 후보 없음');
    return { ok: true, scanned: 0, promoted: 0 };
  }

  console.log(`[watchlist] 스캔 시작 — ${candidates.length}개 후보`);

  let failStreak = 0;

  for (let i = 0; i < candidates.length; i++) {
    const sym = typeof candidates[i] === 'string' ? candidates[i] : candidates[i].ticker;

    try {
      const { rows, saveRows, callWall, upside, squeeze, spot, vannaMetrics } = await analyzeSymbol(sym);
      failStreak = 0;
      // 편입 기준: concentration_count >= 2 AND vanna_limit >= spot x 1.05
      const isCallWall = callWall.concentration_count >= 2 &&
        vannaMetrics.vanna_limit != null &&
        vannaMetrics.vanna_limit >= spot * 1.05;

      scanned.push({ symbol: sym, concentration_count: callWall.concentration_count, vanna_limit: vannaMetrics.vanna_limit ?? null });

      // last_scan_date 업데이트 (통과 여부 무관)
      await fetch(`${cfWorkerUrl}/api/watchlist/scan-result`, {
        method:  'POST',
        headers: {
          'Content-Type':  'application/json',
          'x-cron-secret': cronSecret,
        },
        body: JSON.stringify({
          ticker:         sym,
          last_scan_date: getTodayET(),
          promote:        isCallWall,
        }),
        signal: AbortSignal.timeout(8000),
      });

      if (isCallWall) {
        promoted.push({
          symbol:              sym,
          target_strike:       callWall.target_strike,
          concentration_count: callWall.concentration_count,
          upside:              upside,
        });
        console.log(
          `[watchlist] ★ 승격: ${sym} | Call Wall $${callWall.target_strike} ` +
          `(${callWall.concentration_count}개 만기 집중)`
        );

        // 승격 즉시 daily_screener에 저장
        await saveSymbolRows(cfWorkerUrl, cronSecret, sym, saveRows ?? rows, updatedAt);

        // screened_tickers WATCHLIST 그룹으로 자동 편입 (enroll-group)
        await fetch(`${cfWorkerUrl}/api/watchlist/enroll-group`, {
          method:  'POST',
          headers: {
            'Content-Type':  'application/json',
            'x-cron-secret': cronSecret,
          },
          body:    JSON.stringify({ ticker: sym }),
          signal:  AbortSignal.timeout(8000),
        }).catch(e => console.warn(`[watchlist] ${sym} 그룹 편입 실패:`, e.message));

        // screened_tickers 집계값 업데이트
        await updateScreenedTicker(cfWorkerUrl, cronSecret, sym, spot, callWall, upside, rows, squeeze, vannaMetrics)
          .catch(e => console.warn(`[watchlist] ${sym} screened_tickers 업데이트 실패:`, e.message));

      } else {
        console.log(
          `[watchlist] — 미달: ${sym} | 집중 만기 ${callWall.concentration_count}개 (기준 4개 미만)`
        );
      }

    } catch (err) {
      console.error(`[watchlist] ${sym} 오류:`, err.message);
      errors.push({ symbol: sym, error: err.message });
      failStreak++;
    }

    if (onProgress) {
      onProgress({ done: i + 1, total: candidates.length, promoted: promoted.length, errors: errors.length });
    }

    // 공급자 장애/토큰 오류/크레딧 소진이면 남은 종목에 같은 실패를 반복하지 않고 중단
    if (failStreak >= MAX_FAIL_STREAK) {
      console.error(`[watchlist] 연속 ${MAX_FAIL_STREAK}회 실패 — 스캔 중단 (공급자/토큰/크레딧 확인)`);
      break;
    }

    // 요청 분산 (공급자별 간격은 scanPacing 참고)
    if (i < candidates.length - 1) {
      const pace = scanPacing();
      await jitteredDelay(pace.base, pace.jitter);

      // N종목마다 추가 휴식 (버스트 방지, CBOE 시절 설정; Marketdata는 0이라 건너뜀)
      if (pace.burstEvery > 0 && (i + 1) % pace.burstEvery === 0) {
        console.log(`[watchlist] 버스트 방지 대기 (${i + 1}/${candidates.length})...`);
        await sleep(10000);
      }
    }
  }

  console.log(
    `[watchlist] 스캔 완료 — 스캔 ${scanned.length}개, 승격 ${promoted.length}개, 오류 ${errors.length}개`
  );

  return {
    ok:       true,
    scanned:  scanned.length,
    promoted: promoted.length,
    errors:   errors.length,
    promotedList: promoted,
    errorList:    errors,
  };
}

// ══════════════════════════════════════════════════════════
// 기준 미달 종목 정리
// 조건: concentration_count <= 3 OR 상승여력 < 3%
// 대상: screened_tickers의 WATCHLIST 그룹 종목
// ══════════════════════════════════════════════════════════
export async function pruneWatchlistGroup(cfWorkerUrl, cronSecret) {
  const headers = {
    'Content-Type':  'application/json',
    'x-cron-secret': cronSecret,
  };

  // WATCHLIST + MONITOR 전체 조회
  const res = await fetch(`${cfWorkerUrl}/api/screener/all-active-tickers`, {
    headers,
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`all-active-tickers HTTP ${res.status}`);
  const { tickers } = await res.json();

  const removed  = [];
  const promoted = [];
  const kept     = [];

  // 연속 실패 차단: 공급자 장애·토큰 오류·크레딧 소진이면 수백 종목 로그만 쏟지 않고 중단.
  // (실패한 종목은 삭제하지 않고 유지하므로 중단해도 데이터는 안전)
  const MAX_CONSECUTIVE_FAILS = 10;
  let consecutiveFails = 0;
  let aborted = false;
  const list = tickers ?? [];

  for (let idx = 0; idx < list.length; idx++) {
    const row = list[idx];
    const spot       = row.spot_price ?? 0;
    const vannaLimit = row.vanna_limit ?? null;
    const groupCode  = row.group_code;
    const count      = row.concentration_count ?? 0;

    try {
      const { vannaMetrics, vannaMetricsEx } = await analyzeSymbol(row.ticker);
      consecutiveFails = 0;
      const vannaLimitFull = vannaMetrics?.vanna_limit ?? null;
      const vannaLimitEx   = vannaMetricsEx?.vanna_limit ?? null;

      if (groupCode === 'WATCHLIST') {
        // WATCHLIST: 집중도 3 이상 + 근월물 제외 vanna_limit이 더 높으면 MONITOR로 이동
        const shouldPromote =
          count >= 3 &&
          vannaLimitFull != null &&
          vannaLimitEx != null &&
          vannaLimitEx > vannaLimitFull;

        if (shouldPromote) {
          await fetch(`${cfWorkerUrl}/api/watchlist/move-to-monitor`, {
            method:  'POST',
            headers,
            body:    JSON.stringify({ ticker: row.ticker }),
            signal:  AbortSignal.timeout(10000),
          });
          promoted.push({ symbol: row.ticker, vanna_limit: vannaLimitFull, vanna_limit_ex: vannaLimitEx });
          console.log(`[prune] MONITOR 이동: ${row.ticker} (집중도:${count}, vanna_limit:${vannaLimitFull} → ex:${vannaLimitEx})`);
        } else {
          kept.push(row.ticker);
        }

      } else if (groupCode === 'MONITOR') {
        // MONITOR: vanna_limit 2% 미만 + 근월물 제외 vanna_limit이 더 낮으면 삭제
        const isTooClose = vannaLimitFull == null || ((vannaLimitFull - spot) / spot) < 0.02;
        const isFading =
          isTooClose && (
            vannaLimitEx == null ||
            vannaLimitFull == null ||
            vannaLimitEx <= vannaLimitFull
          );

        if (isFading) {
          await fetch(`${cfWorkerUrl}/api/watchlist/prune`, {
            method:  'POST',
            headers,
            body:    JSON.stringify({ ticker: row.ticker, group_code: 'MONITOR' }),
            signal:  AbortSignal.timeout(10000),
          });
          removed.push({ symbol: row.ticker, vanna_limit: vannaLimitFull, reason: 'monitor_fading' });
          console.log(`[prune] MONITOR 제거: ${row.ticker} (vanna_limit:${vannaLimitFull} → ex:${vannaLimitEx})`);
        } else {
          kept.push(row.ticker);
        }
      }

    } catch (e) {
      console.warn(`[prune] ${row.ticker} 분석 실패:`, e.message);
      kept.push(row.ticker);
      consecutiveFails++;
      if (consecutiveFails >= MAX_CONSECUTIVE_FAILS) {
        aborted = true;
        console.error(`[prune] 연속 ${MAX_CONSECUTIVE_FAILS}회 실패 — 공급자/토큰/크레딧 확인 필요, 나머지 ${list.length - idx - 1}개는 건너뛰고 유지`);
        for (const r of list.slice(idx + 1)) kept.push(r.ticker);
        break;
      }
    }

    // 종목 사이 간격 (공급자 속도 제한 완화)
    if (idx < list.length - 1) await jitteredDelay(400, 300);
  }

  console.log(`[prune] 완료${aborted ? '(중단)' : ''} — 제거 ${removed.length}개, MONITOR 이동 ${promoted.length}개, 유지 ${kept.length}개`);
  return { ok: !aborted, aborted, removed, promoted, kept: kept.length };
}

// ============================================
// Yahoo Finance batch quote
//
// 여러 심볼을 한 번에 조회해 현재가 반환
// 반환값: { AAPL: { price, marketState }, NVDA: { ... }, ... }
//
// Railway 서버의 /live-prices 엔드포인트를 통해 Yahoo Finance 조회
// (CF Worker IP는 Yahoo에 차단됨 → Railway IP 사용)
// ============================================
export async function fetchYahooBatchQuote(railwayUrl, cronSecret, symbols) {
  if (!symbols?.length) return {};

  const url = `${railwayUrl}/live-prices?symbols=${encodeURIComponent(symbols.join(','))}`;
  const res = await fetch(url, {
    headers: { 'x-cron-secret': cronSecret },
    signal:  AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`live-prices HTTP ${res.status}`);

  const data = await res.json();
  // data.quotes: [{ symbol, regularMarketPrice, marketState }, ...]
  const result = {};
  for (const q of (data.quotes ?? [])) {
    if (q.symbol && q.regularMarketPrice != null) {
      result[q.symbol] = {
        price:       Math.round(q.regularMarketPrice * 100) / 100,
        marketState: q.marketState ?? 'UNKNOWN',
      };
    }
  }
  return result;
}
