// 조회 탭 Worker 라우트 테스트 — node cloudflare/test/lookup.test.mjs (네트워크 없음)
import assert from 'node:assert/strict';
import {
  handleLookup, isLookupPath, LOOKUP_FRESH_MS, LOOKUP_MIN_REFRESH_MS,
} from '../src/lookup.js';

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ✓', name); }
  catch (e) { fail++; console.log('  ✗', name, '\n    ', e.message); }
}

function fakeKV() {
  const m = new Map();
  return {
    m, puts: [],
    async get(k, opt) { const v = m.get(k); if (v == null) return null; return opt?.type === 'json' ? JSON.parse(v) : v; },
    async put(k, v, opt) { this.puts.push({ k, opt }); m.set(k, v); },
  };
}
const BASE = 'https://w.example';
const env  = (kv) => ({ DEX_KV: kv, RAILWAY_URL: 'https://rail.example', CRON_SECRET: 's3cret' });
const get  = (p) => new Request(BASE + p);
const NOW  = Date.parse('2026-12-17T15:00:00Z');
const okBody = (sym, at = new Date(NOW).toISOString()) =>
  ({ ok: true, symbol: sym, spot: 100, updated_at: at, expirations: { '2027-01-15': { strikes: [] } } });

function railway(status, body) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return { status, json: async () => body };
  };
  return { calls, fetchImpl };
}

await t('라우트 판별', () => {
  assert.ok(isLookupPath('/api/lookup/dex/NVDA'));
  assert.ok(isLookupPath('/api/lookup/recent'));
  assert.ok(!isLookupPath('/api/dex/spy'));
  assert.ok(!isLookupPath('/api/lookup/dex/a/b'));
});

await t('첫 조회: Railway에 비밀값과 함께 요청하고 KV에 저장, 최근 목록 갱신', async () => {
  const kv = fakeKV(); const r = railway(200, okBody('NVDA'));
  const res = await handleLookup(get('/api/lookup/dex/nvda'), env(kv), {}, { fetchImpl: r.fetchImpl, now: NOW });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.cached, false);
  assert.equal(r.calls.length, 1);
  assert.equal(r.calls[0].url, 'https://rail.example/dex-lookup');
  assert.equal(r.calls[0].init.headers['x-cron-secret'], 's3cret');
  assert.deepEqual(JSON.parse(r.calls[0].init.body), { symbol: 'NVDA' });
  assert.ok(kv.m.has('lookup:dex:NVDA'));
  assert.ok(kv.puts.find(p => p.k === 'lookup:dex:NVDA').opt.expirationTtl > 0);
  assert.equal(JSON.parse(kv.m.get('lookup:recent'))[0].symbol, 'NVDA');
});

await t(`${LOOKUP_FRESH_MS / 60000}분 안 재조회는 캐시 (공급자 호출 없음)`, async () => {
  const kv = fakeKV();
  kv.m.set('lookup:dex:NVDA', JSON.stringify(okBody('NVDA', new Date(NOW - 5 * 60_000).toISOString())));
  const r = railway(200, okBody('NVDA'));
  const res = await handleLookup(get('/api/lookup/dex/NVDA'), env(kv), {}, { fetchImpl: r.fetchImpl, now: NOW });
  const body = await res.json();
  assert.equal(r.calls.length, 0);
  assert.equal(body.cached, true);
  assert.equal(body.age_sec, 300);
});

await t('refresh=1 은 1분 지난 캐시만 새로 부름', async () => {
  const kv = fakeKV();
  kv.m.set('lookup:dex:AMD', JSON.stringify(okBody('AMD', new Date(NOW - LOOKUP_MIN_REFRESH_MS / 2).toISOString())));
  const r1 = railway(200, okBody('AMD'));
  await handleLookup(get('/api/lookup/dex/AMD?refresh=1'), env(kv), {}, { fetchImpl: r1.fetchImpl, now: NOW });
  assert.equal(r1.calls.length, 0);

  kv.m.set('lookup:dex:AMD', JSON.stringify(okBody('AMD', new Date(NOW - 2 * 60_000).toISOString())));
  const r2 = railway(200, okBody('AMD'));
  const res = await handleLookup(get('/api/lookup/dex/AMD?refresh=1'), env(kv), {}, { fetchImpl: r2.fetchImpl, now: NOW });
  assert.equal(r2.calls.length, 1);
  assert.equal((await res.json()).cached, false);
});

await t('잘못된 티커는 Railway를 부르지 않고 400', async () => {
  const kv = fakeKV(); const r = railway(200, okBody('X'));
  for (const p of ['/api/lookup/dex/..%2Fetc', '/api/lookup/dex/TOOLONGX', '/api/lookup/dex/1AB']) {
    const res = await handleLookup(get(p), env(kv), {}, { fetchImpl: r.fetchImpl, now: NOW });
    assert.equal(res.status, 400, p);
  }
  assert.equal(r.calls.length, 0);
});

await t('Railway 실패 + 예전 결과 있음 → 예전 결과에 stale 표시', async () => {
  const kv = fakeKV();
  kv.m.set('lookup:dex:TSLA', JSON.stringify(okBody('TSLA', new Date(NOW - 30 * 60_000).toISOString())));
  const r = railway(404, { ok: false, reason: 'not_cached', error: '캐시에 없음' });
  const res = await handleLookup(get('/api/lookup/dex/TSLA'), env(kv), {}, { fetchImpl: r.fetchImpl, now: NOW });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.stale, true);
  assert.equal(body.refresh_error.reason, 'not_cached');
  assert.ok(body.expirations);
});

await t('Railway 실패 + 예전 결과 없음 → 이유 그대로 전달, 저장 안 함', async () => {
  const kv = fakeKV(); const r = railway(404, { ok: false, reason: 'no_options', error: '옵션 없음' });
  const res = await handleLookup(get('/api/lookup/dex/ZZZZ'), env(kv), {}, { fetchImpl: r.fetchImpl, now: NOW });
  assert.equal(res.status, 404);
  assert.equal((await res.json()).reason, 'no_options');
  assert.equal(kv.puts.length, 0);
});

await t('Railway 연결 오류는 502', async () => {
  const kv = fakeKV();
  const res = await handleLookup(get('/api/lookup/dex/IBM'), env(kv), {}, {
    fetchImpl: async () => { throw new Error('ECONNRESET'); }, now: NOW,
  });
  assert.equal(res.status, 502);
  assert.equal((await res.json()).reason, 'railway_error');
});

await t('최근 목록: 같은 종목은 맨 앞으로, 중복 없이', async () => {
  const kv = fakeKV();
  for (const s of ['AAA', 'BBB', 'AAA']) {
    const r = railway(200, okBody(s));
    await handleLookup(get(`/api/lookup/dex/${s}`), env(kv), {}, { fetchImpl: r.fetchImpl, now: NOW });
  }
  const res = await handleLookup(get('/api/lookup/recent'), env(kv), {}, { now: NOW });
  assert.deepEqual((await res.json()).symbols.map(x => x.symbol), ['AAA', 'BBB']);
});

await t('현재가: Railway /quote를 비밀값과 함께 부르고 KV에는 쓰지 않는다', async () => {
  const kv = fakeKV();
  const r  = railway(200, { ok: true, symbol: 'NVDA', price: 181.2, change_pct: 1.5 });
  assert.ok(isLookupPath('/api/lookup/quote/NVDA'));
  const res = await handleLookup(get('/api/lookup/quote/nvda'), env(kv), {}, { fetchImpl: r.fetchImpl, now: NOW });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).price, 181.2);
  assert.equal(r.calls[0].url, 'https://rail.example/quote?symbol=NVDA');
  assert.equal(r.calls[0].init.headers['x-cron-secret'], 's3cret');
  assert.equal(kv.puts.length, 0);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
});

await t('현재가: 잘못된 티커는 400, Railway를 부르지 않음', async () => {
  const r = railway(200, {});
  const res = await handleLookup(get('/api/lookup/quote/%E0%A4%A'), env(fakeKV()), {}, { fetchImpl: r.fetchImpl, now: NOW });
  assert.equal(res.status, 400);
  const res2 = await handleLookup(get('/api/lookup/quote/1ABC'), env(fakeKV()), {}, { fetchImpl: r.fetchImpl, now: NOW });
  assert.equal(res2.status, 400);
  assert.equal(r.calls.length, 0);
});

await t('현재가: Railway 실패는 이유와 함께 그대로 알린다', async () => {
  const r = railway(502, { ok: false, reason: 'quote_failed', error: 'Yahoo HTTP 429' });
  const res = await handleLookup(get('/api/lookup/quote/NVDA'), env(fakeKV()), {}, { fetchImpl: r.fetchImpl, now: NOW });
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.equal(body.reason, 'quote_failed');
  assert.match(body.error, /429/);
  const boom = await handleLookup(get('/api/lookup/quote/NVDA'), env(fakeKV()), {},
    { fetchImpl: async () => { throw new Error('down'); }, now: NOW });
  assert.equal(boom.status, 502);
  assert.match((await boom.json()).error, /down/);
});

console.log(`\n결과: ${pass} 통과, ${fail} 실패`);
if (fail) process.exit(1);
