// ============================================
// lookup.js — 조회 탭 (일반 종목 옵션 분석) API
//
//   GET /api/lookup/dex/:symbol[?refresh=1]
//     Railway POST /dex-lookup 결과를 KV(lookup:dex:SYMBOL)에 잠시 캐시해서 돌려준다.
//     응답 형태는 /api/dex/spy와 같은 { expirations } + { symbol, spot, cached, age_sec }.
//     Marketdata cached 모드는 조회 1번에 1크레딧이라, 같은 종목을 여러 번 열어도
//     FRESH_MS 안에서는 공급자를 다시 부르지 않는다.
//   GET /api/lookup/recent
//     최근 조회한 종목 목록 (빠른 버튼용)
//   GET /api/lookup/quote/:symbol
//     현재가만 (Railway GET /quote → Finnhub, 없으면 Yahoo, 크레딧 없음). 조회 탭이 장중 15초마다 부른다.
//     KV에 쓰지 않는다 (쓰기 한도). Railway가 10초 동안 메모리에 담아 둔다.
// ============================================

export const LOOKUP_FRESH_MS       = 10 * 60_000; // 이 안이면 캐시를 그대로 준다
export const LOOKUP_MIN_REFRESH_MS = 60_000;      // ?refresh=1 이어도 1분 안에는 다시 부르지 않음
export const LOOKUP_KEEP_SEC       = 6 * 3600;    // Railway가 실패할 때 대신 보여 줄 마지막 결과 보관
export const LOOKUP_RECENT_MAX     = 12;

// railway/dex-lookup.js의 LOOKUP_SYMBOL_RE와 같은 규칙
export const LOOKUP_SYMBOL_RE = /^[A-Z][A-Z0-9]{0,5}([.\-][A-Z])?$/;

const ROUTE_DEX    = /^\/api\/lookup\/dex\/([^/]{1,12})$/;
const ROUTE_RECENT = '/api/lookup/recent';
const ROUTE_QUOTE  = /^\/api\/lookup\/quote\/([^/]{1,12})$/;

export function isLookupPath(path) {
  return path === ROUTE_RECENT || ROUTE_DEX.test(path) || ROUTE_QUOTE.test(path);
}

/**
 * @param {Request} request
 * @param {object} env   DEX_KV, RAILWAY_URL, CRON_SECRET
 * @param {object} deps  { fetchImpl, now } — 테스트용
 */
export async function handleLookup(request, env, corsHeaders = {}, deps = {}) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now       = deps.now ?? Date.now();
  const url  = new URL(request.url);
  const path = url.pathname;
  const reply = (data, status = 200) => new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...corsHeaders },
  });

  if (request.method !== 'GET') return reply({ error: 'GET only' }, 405);

  if (path === ROUTE_RECENT) {
    const list = (await env.DEX_KV.get('lookup:recent', { type: 'json' })) ?? [];
    return reply({ symbols: Array.isArray(list) ? list : [] });
  }

  const qm = path.match(ROUTE_QUOTE);
  if (qm) {
    let sym = '';
    try { sym = decodeURIComponent(qm[1]).trim().toUpperCase(); } catch (_) {}
    return _quote(sym, env, fetchImpl, reply);
  }

  const m = path.match(ROUTE_DEX);
  const symbol = decodeURIComponent(m?.[1] ?? '').trim().toUpperCase();
  if (!LOOKUP_SYMBOL_RE.test(symbol)) {
    return reply({ ok: false, reason: 'bad_symbol', error: '티커 형식이 올바르지 않습니다' }, 400);
  }

  const key    = `lookup:dex:${symbol}`;
  const cached = await env.DEX_KV.get(key, { type: 'json' });
  const ageMs  = cached?.updated_at ? now - Date.parse(cached.updated_at) : Infinity;
  const wantRefresh = url.searchParams.get('refresh') === '1';

  const serveCached = (extra = {}) => reply({
    ...cached, cached: true, age_sec: Math.max(0, Math.round(ageMs / 1000)), ...extra,
  });

  if (cached && (ageMs < LOOKUP_MIN_REFRESH_MS || (!wantRefresh && ageMs < LOOKUP_FRESH_MS))) {
    await _pushRecent(env, symbol, now);
    return serveCached();
  }

  // Railway에서 새로 계산
  let res, data;
  try {
    res = await fetchImpl(`${env.RAILWAY_URL}/dex-lookup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-cron-secret': env.CRON_SECRET || '' },
      body: JSON.stringify({ symbol }),
      signal: AbortSignal.timeout(60_000),
    });
    data = await res.json().catch(() => null);
  } catch (e) {
    data = { ok: false, reason: 'railway_error', error: `계산 서버 연결 실패: ${e.message}` };
    res = { status: 502 };
  }

  if (res.status === 200 && data?.ok && data.expirations) {
    await env.DEX_KV.put(key, JSON.stringify(data), { expirationTtl: LOOKUP_KEEP_SEC });
    await _pushRecent(env, symbol, now);
    return reply({ ...data, cached: false, age_sec: 0 });
  }

  // 실패: 예전 결과가 있으면 그걸 보여 주고 실패 이유를 함께 알림
  const failure = {
    ok: false,
    symbol,
    reason: data?.reason ?? 'railway_error',
    error:  data?.error ?? `계산 서버 응답 ${res.status}`,
  };
  if (cached) return serveCached({ stale: true, refresh_error: failure });
  return reply(failure, res.status >= 400 ? res.status : 502);
}

async function _quote(symbol, env, fetchImpl, reply) {
  if (!LOOKUP_SYMBOL_RE.test(symbol)) {
    return reply({ ok: false, reason: 'bad_symbol', error: '티커 형식이 올바르지 않습니다' }, 400);
  }
  try {
    const res = await fetchImpl(`${env.RAILWAY_URL}/quote?symbol=${encodeURIComponent(symbol)}`, {
      headers: { 'x-cron-secret': env.CRON_SECRET || '' },
      signal: AbortSignal.timeout(12_000),
    });
    const data = await res.json().catch(() => null);
    if (res.status === 200 && data?.ok && data.price > 0) return reply(data);
    return reply({
      ok: false, symbol,
      reason: data?.reason ?? 'railway_error',
      error:  data?.error ?? `계산 서버 응답 ${res.status}`,
    }, res.status >= 400 ? res.status : 502);
  } catch (e) {
    return reply({ ok: false, symbol, reason: 'railway_error', error: `계산 서버 연결 실패: ${e.message}` }, 502);
  }
}

async function _pushRecent(env, symbol, now) {
  try {
    const prev = (await env.DEX_KV.get('lookup:recent', { type: 'json' })) ?? [];
    if (Array.isArray(prev) && prev[0]?.symbol === symbol) return;  // 이미 맨 앞이면 쓰지 않음
    const list = [{ symbol, at: new Date(now).toISOString() },
      ...(Array.isArray(prev) ? prev : []).filter(x => x?.symbol && x.symbol !== symbol)]
      .slice(0, LOOKUP_RECENT_MAX);
    await env.DEX_KV.put('lookup:recent', JSON.stringify(list));
  } catch (_) { /* 최근 목록은 실패해도 무시 */ }
}
