// ============================================
// option-chain.js — 옵션체인 공급자 어댑터
//
// 모든 호출부(vanna_analyzer.js, screener-engine.js)는 이 파일의
// fetchOptionChain(symbol)만 부른다. 반환 형태는 예전 CBOE 응답과 같다:
//   { data: { current_price, options: [{ option, iv, delta, gamma, theo,
//                                         open_interest, volume, bid, ask }] },
//     _meta: { provider, updatedMs, ... } }
//
// 공급자 선택 (호출 시점에 env를 읽으므로 재배포 없이 Railway 변수만 바꿔도 됨):
//   OPTIONS_PROVIDER = marketdata (기본) | cboe (롤백용 — 현재 CBOE가 차단 중)
//
// Marketdata 설정:
//   MARKETDATA_TOKEN        (필수) API 토큰 — 코드/깃에 넣지 말고 Railway 변수로만
//   MARKETDATA_MODE         cached (기본, 호출당 1크레딧) | live (계약당 1크레딧 — 비추천)
//   MARKETDATA_MAXAGE       선택. 예: 5min (cached 데이터 허용 연령)
//   MARKETDATA_CONCURRENCY  동시 요청 수 (기본 2)
//   MARKETDATA_MIN_INTERVAL_MS 요청 시작 간격 (기본 250)
//   OPTIONS_CACHE_TTL_MS    같은 종목 재요청 합치기 (기본 30000)
// ============================================

const CBOE_BASE = process.env.CBOE_BASE || 'https://cdn.cboe.com/api/global/delayed_quotes/options';
const MD_BASE   = process.env.MARKETDATA_BASE || 'https://api.marketdata.app';

const SYMBOL_RE = /^[A-Z0-9.\-^]{1,10}$/;

// ── 상태 (진단용) ─────────────────────────────────────────────
const status = {
  provider:      null,
  calls:         0,
  cacheHits:     0,
  failures:      0,
  lastOkAt:      null,
  lastError:     null,
  creditsLeft:   null,   // x-api-ratelimit-remaining
  creditsLimit:  null,
};
export function getOptionProviderStatus() { return { ...status }; }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 요청 제한기: 동시성 + 시작 간격 ────────────────────────────
let _active = 0;
let _nextStartAt = 0;
const _waiters = [];

async function acquire() {
  const maxConc = Math.max(1, Number(process.env.MARKETDATA_CONCURRENCY) || 2);
  if (_active >= maxConc) {
    await new Promise((resolve) => _waiters.push(resolve));
  } else {
    _active++;
  }
  const gap = Math.max(0, Number(process.env.MARKETDATA_MIN_INTERVAL_MS ?? 250));
  const now = Date.now();
  const startAt = Math.max(now, _nextStartAt);
  _nextStartAt = startAt + gap;
  if (startAt > now) await sleep(startAt - now);
}
function release() {
  const next = _waiters.shift();
  if (next) next();      // 슬롯을 그대로 다음 대기자에게 넘김
  else _active--;
}

// ── 결과 캐시 + 진행 중 요청 합치기 ───────────────────────────
const _cache = new Map(); // key → { ts, promise }

function cacheTtl() {
  const v = Number(process.env.OPTIONS_CACHE_TTL_MS);
  return Number.isFinite(v) && v >= 0 ? v : 30_000;
}

// ── 장중 판정 (ET 평일 09:30~16:00) — 오래된 데이터 경고용 ─────
function isUsMarketHours(nowMs = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date(nowMs));
  const get = (t) => parts.find((p) => p.type === t)?.value;
  const wd = get('weekday');
  if (wd === 'Sat' || wd === 'Sun') return false;
  const mins = (Number(get('hour')) % 24) * 60 + Number(get('minute'));
  return mins >= 9 * 60 + 30 && mins < 16 * 60;
}

let _lastStaleWarn = 0;
function warnIfStale(symbol, updatedMs) {
  if (!updatedMs || !isUsMarketHours()) return;
  const ageMin = (Date.now() - updatedMs) / 60_000;
  if (ageMin > 45 && Date.now() - _lastStaleWarn > 300_000) {
    _lastStaleWarn = Date.now();
    console.warn(`[option-chain] ${symbol} 장중인데 데이터가 ${Math.round(ageMin)}분 전 것입니다 (cached 모드 연령 확인 필요)`);
  }
}

// ═════════════════════════════════════════════════════════════
// 공개 API
// ═════════════════════════════════════════════════════════════
// opts: Marketdata 체인 범위 제한 (선택). 지정하면 expiration=all 대신 이 값으로 요청한다.
//   { dte: '0-62', minOpenInterest: 1, strikeLimit: 2 }  — SPX처럼 체인이 큰 종목용
//   CBOE(롤백용)는 opts를 무시한다.
const CHAIN_OPT_KEYS = ['dte', 'minOpenInterest', 'strikeLimit'];
const CHAIN_OPT_RE = /^[0-9<>=\-]{1,12}$/;

export function chainParams(opts = {}, mode = 'cached', maxage = '') {
  const params = new URLSearchParams();
  let ranged = false;
  for (const k of CHAIN_OPT_KEYS) {
    const v = opts?.[k];
    if (v == null || v === '') continue;
    const sv = String(v);
    if (!CHAIN_OPT_RE.test(sv)) throw new Error(`옵션체인: 잘못된 ${k} "${sv}"`);
    params.set(k, sv);
    if (k === 'dte') ranged = true;
  }
  if (!ranged) params.set('expiration', 'all');
  if (mode !== 'live') {
    params.set('mode', 'cached');
    if (maxage) params.set('maxage', maxage);
  }
  return params;
}

export async function fetchOptionChain(symbol, opts = {}) {
  const sym = String(symbol ?? '').trim().toUpperCase();
  if (!SYMBOL_RE.test(sym)) throw new Error(`옵션체인: 잘못된 심볼 "${symbol}"`);

  const provider = (process.env.OPTIONS_PROVIDER || 'marketdata').toLowerCase();
  status.provider = provider;
  const optKey = CHAIN_OPT_KEYS.filter(k => opts?.[k] != null && opts[k] !== '').map(k => `${k}=${opts[k]}`).join('&');
  const key = `${provider}:${sym}${optKey ? '?' + optKey : ''}`;

  const ttl = cacheTtl();
  const hit = _cache.get(key);
  if (hit && Date.now() - hit.ts < ttl) {
    status.cacheHits++;
    return hit.promise;
  }

  // 만료 항목 정리 (종목 수가 많아도 메모리가 불어나지 않게)
  if (_cache.size > 200) {
    const now = Date.now();
    for (const [k, v] of _cache) if (now - v.ts >= ttl) _cache.delete(k);
  }

  const promise = (provider === 'cboe' ? fetchCboe(sym) : fetchMarketdata(sym, opts))
    .catch((e) => { _cache.delete(key); throw e; });
  _cache.set(key, { ts: Date.now(), promise });
  return promise;
}

// ═════════════════════════════════════════════════════════════
// CBOE (롤백용)
// ═════════════════════════════════════════════════════════════
async function fetchCboe(symbol) {
  const res = await fetch(`${CBOE_BASE}/${encodeURIComponent(symbol)}.json`, {
    headers: { 'User-Agent': 'DexBoard/1.0' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`CBOE HTTP ${res.status} for ${symbol}`);
  const json = await res.json();
  json._meta = { provider: 'cboe' };
  return json;
}

// ═════════════════════════════════════════════════════════════
// Marketdata.app
// ═════════════════════════════════════════════════════════════
async function fetchMarketdata(symbol, opts = {}) {
  const token = process.env.MARKETDATA_TOKEN;
  if (!token) throw new Error('옵션체인: MARKETDATA_TOKEN 환경변수가 없습니다');

  const mode = (process.env.MARKETDATA_MODE || 'cached').toLowerCase();
  const params = chainParams(opts, mode, process.env.MARKETDATA_MAXAGE || '');
  const url = `${MD_BASE}/v1/options/chain/${encodeURIComponent(symbol)}/?${params}`;

  const maxAttempts = 3;
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    await acquire();
    status.calls++;
    let res, body;
    try {
      res = await fetch(url, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(45_000),
      });
      noteCredits(res);
      try { body = await res.json(); } catch { body = null; }
    } catch (e) {
      lastErr = new Error(`Marketdata 네트워크 오류 ${symbol}: ${e.message}`);
      release();
      if (attempt < maxAttempts) { await sleep(1000 * attempt); continue; }
      break;
    }
    release();

    // 정상: 200, 203(캐시/비권위 응답). 검증된 응답 코드는 둘 다 데이터 포함.
    if (res.status === 200 || res.status === 203) {
      if (body?.s === 'no_data') {
        return { data: { current_price: null, options: [] }, _meta: { provider: 'marketdata', noData: true } };
      }
      if (body?.s !== 'ok') {
        lastErr = new Error(`Marketdata 응답 이상 ${symbol}: ${JSON.stringify(body)?.slice(0, 160)}`);
        break;
      }
      const out = transformMarketdata(body, symbol);
      status.lastOkAt = Date.now();
      status.lastError = null;
      warnIfStale(symbol, out._meta.updatedMs);
      return out;
    }

    // cached 모드에서 캐시에 없는 종목: 204, 크레딧 차감 없음.
    // live로 다시 부르면 계약 수만큼 크레딧이 들어서 자동으로 넘어가지 않는다.
    if (res.status === 204) {
      return { data: { current_price: null, options: [] }, _meta: { provider: 'marketdata', noData: true, notCached: true } };
    }

    // 데이터 없음
    if (res.status === 404) {
      return { data: { current_price: null, options: [] }, _meta: { provider: 'marketdata', noData: true } };
    }

    // 재시도 대상: 429(속도 제한), 5xx
    if (res.status === 429 || res.status >= 500) {
      const ra = Number(res.headers.get('retry-after'));
      const wait = Number.isFinite(ra) && ra > 0 ? Math.min(ra, 30) * 1000 : 1000 * attempt * 2;
      lastErr = new Error(`Marketdata HTTP ${res.status} ${symbol}`);
      if (attempt < maxAttempts) { await sleep(wait); continue; }
      break;
    }

    // 재시도 무의미: 인증/결제/한도 (401, 402, 403 …)
    const hint = res.status === 401 ? ' (토큰 확인)' : res.status === 402 || res.status === 403 ? ' (플랜/크레딧 확인)' : '';
    lastErr = new Error(`Marketdata HTTP ${res.status} ${symbol}${hint}: ${JSON.stringify(body)?.slice(0, 120) ?? ''}`);
    break;
  }

  status.failures++;
  status.lastError = lastErr?.message ?? 'unknown';
  throw lastErr ?? new Error(`Marketdata 실패 ${symbol}`);
}

let _lastCreditWarn = 0;
function noteCredits(res) {
  // 헤더가 없으면(null) Number(null)=0 이 되므로 반드시 먼저 걸러낸다
  const remRaw = res.headers.get('x-api-ratelimit-remaining');
  const limRaw = res.headers.get('x-api-ratelimit-limit');
  const rem = remRaw == null || remRaw === '' ? NaN : Number(remRaw);
  const lim = limRaw == null || limRaw === '' ? NaN : Number(limRaw);
  if (Number.isFinite(rem)) {
    status.creditsLeft = rem;
    if (rem < 500 && Date.now() - _lastCreditWarn > 600_000) {
      _lastCreditWarn = Date.now();
      console.warn(`[option-chain] Marketdata 잔여 크레딧 ${rem}`);
    }
  }
  if (Number.isFinite(lim)) status.creditsLimit = lim;
}

// ── 컬럼 배열 → CBOE 행 형태 ──────────────────────────────────
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

export function transformMarketdata(b, symbol = '') {
  const syms = Array.isArray(b?.optionSymbol) ? b.optionSymbol : [];
  const n = syms.length;
  const col = (k) => (Array.isArray(b?.[k]) ? b[k] : null);
  const side = col('side'), strike = col('strike'), exp = col('expiration');
  const bid = col('bid'), ask = col('ask'), last = col('last'), mid = col('mid');
  const vol = col('volume'), oi = col('openInterest');
  const iv = col('iv'), delta = col('delta'), gamma = col('gamma');
  const under = col('underlyingPrice'), updated = col('updated');

  // 기초자산 가격: 첫 유효값
  let spot = null;
  if (under) for (let i = 0; i < n; i++) { if (num(under[i]) > 0) { spot = under[i]; break; } }

  // 최신 갱신 시각
  let updatedMs = null;
  if (updated) {
    let mx = 0;
    for (let i = 0; i < n; i++) if (num(updated[i]) > mx) mx = updated[i];
    if (mx > 0) updatedMs = mx * 1000;
  }

  const options = new Array(n);
  for (let i = 0; i < n; i++) {
    const b_ = num(bid?.[i]), a_ = num(ask?.[i]);
    const m_ = num(mid?.[i]) || (b_ > 0 && a_ > 0 ? (b_ + a_) / 2 : 0);
    options[i] = {
      option:        syms[i],
      iv:            num(iv?.[i]),
      delta:         num(delta?.[i]),
      gamma:         num(gamma?.[i]),
      theo:          m_ || num(last?.[i]),   // CBOE theo 대용: 중간가, 없으면 마지막 체결가
      open_interest: num(oi?.[i]),
      volume:        num(vol?.[i]),
      bid:           b_,
      ask:           a_,
      quote_ms:      num(updated?.[i]) > 0 ? num(updated[i]) * 1000 : null,   // 호가 갱신 시각
      _side:         side?.[i] ?? null,
      _strike:       num(strike?.[i]),
      _exp:          num(exp?.[i]),
    };
  }

  const repaired = repairIv(options, spot);
  for (const o of options) { delete o._side; delete o._strike; delete o._exp; }

  return {
    data: { current_price: spot, options },
    _meta: { provider: 'marketdata', symbol, count: n, updatedMs, ivRepaired: repaired },
  };
}

// ── IV 보정 ────────────────────────────────────────────────────
// 같은 만기·행사가의 콜/풋 IV가 30% 넘게 어긋나면 ITM 쪽이 부정확한 것이므로
// OTM 쪽 IV로 맞춘다. 한쪽 IV가 비어 있으면 다른 쪽 값으로 채운다.
// (정상 범위의 콜/풋 차이는 그대로 둬서 iv_skew 지표를 보존한다.)
const IV_MISMATCH = 0.3;

export function repairIv(options, spot) {
  const pairs = new Map();
  for (const o of options) {
    if (!o._side || !o._strike) continue;
    const k = `${o._exp}|${o._strike}`;
    let p = pairs.get(k);
    if (!p) { p = {}; pairs.set(k, p); }
    p[o._side === 'call' ? 'c' : 'p'] = o;
  }
  let fixed = 0;
  for (const p of pairs.values()) {
    const c = p.c, q = p.p;
    if (!c || !q) continue;
    const ci = c.iv, pi = q.iv;
    if (ci > 0 && pi > 0) {
      if (Math.abs(ci - pi) / Math.max(ci, pi) > IV_MISMATCH) {
        // spot을 알면 OTM 쪽을 신뢰, 모르면 낮은 IV가 아닌 풋 IV 유지(보수적)
        const callIsOtm = spot ? c._strike >= spot : false;
        if (callIsOtm) { q.iv = ci; } else { c.iv = pi; }
        fixed++;
      }
    } else if (ci > 0 && !(pi > 0)) { q.iv = ci; fixed++; }
    else if (pi > 0 && !(ci > 0)) { c.iv = pi; fixed++; }
  }
  return fixed;
}
