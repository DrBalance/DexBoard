// ============================================
// quote.js — 조회 탭 현재가 (아무 종목, 추가 비용 없음)
//
//   1순위: Finnhub /quote (FINNHUB_KEY가 있을 때, 무료 등급 1분 60회, 체결 즉시에 가까움)
//   2순위: Yahoo Finance v8 chart의 meta.regularMarketPrice (키 없음, 갱신 간격 보장 없음)
//
// Marketdata는 시세 1번에 크레딧이 들어서 쓰지 않는다.
// 같은 종목을 여러 화면이 동시에 불러도 QUOTE_TTL_MS 안에서는 한 번만 받는다.
// ============================================

export const QUOTE_TTL_MS = 10_000;
export const QUOTE_SYMBOL_RE = /^[A-Z][A-Z0-9]{0,5}([.\-][A-Z])?$/;

const YAHOO_CHART = process.env.YAHOO_BASE || 'https://query1.finance.yahoo.com/v8/finance/chart';
const FINNHUB_QUOTE = 'https://finnhub.io/api/v1/quote';

const _cache = new Map();   // symbol → { at, value } | { at, pending }

// Yahoo는 BRK.B를 BRK-B로 쓴다
export function yahooSymbol(symbol) {
  return symbol.replace('.', '-');
}

function _round(v) { return Math.round(v * 100) / 100; }

export function parseYahooQuote(json) {
  const meta = json?.chart?.result?.[0]?.meta;
  const price = Number(meta?.regularMarketPrice);
  if (!(price > 0)) return null;
  const prev = Number(meta?.chartPreviousClose ?? meta?.previousClose);
  const timeSec = Number(meta?.regularMarketTime);
  return {
    price:      _round(price),
    prev_close: prev > 0 ? _round(prev) : null,
    market_time: timeSec > 0 ? new Date(timeSec * 1000).toISOString() : null,
    source:     'yahoo',
  };
}

export function parseFinnhubQuote(json) {
  const price = Number(json?.c);
  if (!(price > 0)) return null;
  const prev = Number(json?.pc);
  const timeSec = Number(json?.t);
  return {
    price:      _round(price),
    prev_close: prev > 0 ? _round(prev) : null,
    market_time: timeSec > 0 ? new Date(timeSec * 1000).toISOString() : null,
    source:     'finnhub',
  };
}

async function _fromYahoo(symbol, fetchImpl) {
  const url = `${YAHOO_CHART}/${encodeURIComponent(yahooSymbol(symbol))}?interval=1m&range=1d`;
  const res = await fetchImpl(url, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`Yahoo HTTP ${res.status}`);
  const q = parseYahooQuote(await res.json());
  if (!q) throw new Error('Yahoo: 가격 없음');
  return q;
}

async function _fromFinnhub(symbol, key, fetchImpl) {
  const url = `${FINNHUB_QUOTE}?symbol=${encodeURIComponent(symbol)}&token=${encodeURIComponent(key)}`;
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`Finnhub HTTP ${res.status}`);
  const q = parseFinnhubQuote(await res.json());
  if (!q) throw new Error('Finnhub: 가격 없음');
  return q;
}

/**
 * @returns {Promise<{ok:true, symbol, price, prev_close, change_pct, market_time, source}
 *                  | {ok:false, status, reason, error}>}
 */
export async function getQuote(rawSymbol, deps = {}) {
  const fetchImpl  = deps.fetchImpl ?? fetch;
  const now        = deps.now ?? Date.now();
  const finnhubKey = deps.finnhubKey ?? process.env.FINNHUB_KEY ?? '';

  const symbol = String(rawSymbol ?? '').trim().toUpperCase();
  if (!QUOTE_SYMBOL_RE.test(symbol)) {
    return { ok: false, status: 400, reason: 'bad_symbol', error: '티커 형식이 올바르지 않습니다' };
  }

  const hit = _cache.get(symbol);
  if (hit && now - hit.at < QUOTE_TTL_MS) return hit.pending ? await hit.pending : hit.value;

  const pending = (async () => {
    const errors = [];
    let q = null;
    if (finnhubKey) {
      try { q = await _fromFinnhub(symbol, finnhubKey, fetchImpl); }
      catch (e) { errors.push(e.message); }
    }
    if (!q) {
      try { q = await _fromYahoo(symbol, fetchImpl); }
      catch (e) { errors.push(e.message); }
    }
    if (!q) return { ok: false, status: 502, reason: 'quote_failed', error: errors.join(' / ') || '가격 없음' };
    const change_pct = q.prev_close ? Math.round((q.price - q.prev_close) / q.prev_close * 10000) / 100 : null;
    return { ok: true, symbol, ...q, change_pct };
  })();

  _cache.set(symbol, { at: now, pending });
  const value = await pending;
  if (value.ok) _cache.set(symbol, { at: now, value });
  else _cache.delete(symbol);   // 실패는 다음 요청 때 다시 시도
  return value;
}

export function _clearQuoteCache() { _cache.clear(); }
