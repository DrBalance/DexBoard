// ============================================
// long-closes.js — 1년 실현변동성용 일별 종가 (최근 253개)
//
// D1 price_indicators는 몇 달치뿐이라 1년치가 없다. Railway /api/chart?resolution=D
// (TwelveData 일봉 365개, Railway에서 1시간 캐시)에서 종가만 받는다. 화면에서도 1시간 재사용.
// 실패하면 null — 1년 칸만 비우고 나머지 화면은 그대로 그린다.
// ============================================
import { RAILWAY_URL } from './config.js';
import { JUDGE_THRESHOLDS } from './judge-engine.js';

const TTL_MS = 60 * 60 * 1000;
const _cache = new Map();   // symbol → { at, promise }

// 일봉 응답 → 최근 n+1개 종가 숫자
export function closesFromCandles(data, n = JUDGE_THRESHOLDS.rv1yDays) {
  const c = (data?.candles ?? []).map(x => Number(x?.close)).filter(v => v > 0);
  return c.length ? c.slice(-(n + 1)) : null;
}

export function fetchLongCloses(symbol, { fetchImpl = (u, o) => fetch(u, o), now = Date.now() } = {}) {
  const sym = String(symbol ?? '').toUpperCase();
  if (!sym) return Promise.resolve(null);
  const hit = _cache.get(sym);
  if (hit && now - hit.at < TTL_MS) return hit.promise;
  const promise = (async () => {
    try {
      const r = await fetchImpl(`${RAILWAY_URL}/api/chart?symbol=${encodeURIComponent(sym)}&resolution=D`,
        { signal: AbortSignal.timeout(15_000) });
      if (!r.ok) return null;
      return closesFromCandles(await r.json());
    } catch {
      return null;
    }
  })();
  _cache.set(sym, { at: now, promise });
  promise.then(v => { if (v == null) _cache.delete(sym); });   // 실패는 다음에 다시 시도
  return promise;
}
