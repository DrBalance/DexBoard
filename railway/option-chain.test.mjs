// 옵션체인 어댑터 테스트 — node railway/option-chain.test.mjs (네트워크 없음)
import assert from 'node:assert/strict';
import { fetchOptionChain, transformMarketdata, repairIv, getOptionProviderStatus } from './option-chain.js';
import { analyzeSymbol } from './screener-engine.js';

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ✓', name); }
  catch (e) { fail++; console.log('  ✗', name, '\n    ', e.message); }
}

process.env.OPTIONS_PROVIDER = 'marketdata';
process.env.MARKETDATA_TOKEN = 'test-token-not-real';
process.env.MARKETDATA_MIN_INTERVAL_MS = '0';
process.env.OPTIONS_CACHE_TTL_MS = '0';

const DAY = 86_400_000;
const ymd = ms => new Date(ms).toISOString().slice(0, 10);
const occ = (sym, date, type, strike) =>
  `${sym}${date.slice(2, 4)}${date.slice(5, 7)}${date.slice(8, 10)}${type}${String(Math.round(strike * 1000)).padStart(8, '0')}`;

// 컬럼 배열 응답 만들기
function mdBody(sym, spot, dates, { badItmIv = false } = {}) {
  const c = { s: 'ok', optionSymbol: [], side: [], strike: [], expiration: [], bid: [], ask: [], mid: [],
              last: [], volume: [], openInterest: [], underlyingPrice: [], iv: [], delta: [], gamma: [], updated: [] };
  for (const d of dates) {
    for (const k of [90, 95, 100, 105, 110]) {
      for (const side of ['call', 'put']) {
        const itm = side === 'call' ? k < spot : k > spot;
        c.optionSymbol.push(occ(sym, d, side === 'call' ? 'C' : 'P', k));
        c.side.push(side); c.strike.push(k);
        c.expiration.push(Math.floor(Date.parse(d + 'T21:00:00Z') / 1000));
        c.bid.push(1); c.ask.push(1.2); c.mid.push(1.1); c.last.push(1.05);
        c.volume.push(10); c.openInterest.push(side === 'call' ? 1000 : 800);
        c.underlyingPrice.push(spot);
        c.iv.push(badItmIv && itm ? 0.9 : (side === 'call' ? 0.30 : 0.32));
        c.delta.push(side === 'call' ? 0.5 : -0.5); c.gamma.push(0.05);
        c.updated.push(Math.floor(Date.now() / 1000));
      }
    }
  }
  return c;
}

function fakeResponse(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300, status,
    headers: { get: (k) => headers[k.toLowerCase()] ?? null },
    json: async () => body,
  };
}

const realFetch = globalThis.fetch;
const now = Date.now();
const nearDate = ymd(now + DAY);
const farDates = [10, 17, 24, 31].map(d => ymd(now + d * DAY));

console.log('옵션체인 어댑터');

await t('컬럼 배열 → CBOE 행 형태 (spot, theo=mid, 내부 필드 제거)', () => {
  const out = transformMarketdata(mdBody('TST', 100, [farDates[0]]));
  assert.equal(out.data.current_price, 100);
  assert.equal(out.data.options.length, 10);
  const o = out.data.options[0];
  assert.deepEqual(Object.keys(o).sort(),
    ['ask', 'bid', 'delta', 'gamma', 'iv', 'open_interest', 'option', 'quote_ms', 'theo', 'volume'].sort());
  assert.equal(o.theo, 1.1);
  assert.equal(o.open_interest, 1000);
  assert.ok(out._meta.updatedMs > 0);
  assert.ok(o.quote_ms > 0, '호가 갱신 시각');
});

await t('null 값은 0으로 (예전 CBOE처럼 필터가 걸러냄)', () => {
  const b = mdBody('TST', 100, [farDates[0]]);
  b.iv[0] = null; b.openInterest[0] = null; b.mid[0] = null; b.bid[0] = null; b.ask[0] = null;
  const o = transformMarketdata(b).data.options[0];
  assert.equal(o.iv, 0.32); // 콜 IV가 비었으므로 같은 행사가 풋 IV로 채워짐
  assert.equal(o.open_interest, 0);
  assert.equal(o.theo, 1.05); // mid 없으면 last
});

await t('IV 보정: 콜/풋이 30% 넘게 어긋나면 OTM 쪽 IV로 맞춤', () => {
  const out = transformMarketdata(mdBody('TST', 100, [farDates[0]], { badItmIv: true }));
  for (const o of out.data.options) {
    // 모든 ITM이 0.9였으므로, 보정 후에는 OTM 값(0.30/0.32)만 남아야 한다
    assert.ok(o.iv < 0.5, `${o.option} iv=${o.iv}`);
  }
  assert.ok(out._meta.ivRepaired >= 4);
});

await t('IV 보정: 정상 범위의 콜/풋 차이는 건드리지 않음 (iv_skew 보존)', () => {
  const out = transformMarketdata(mdBody('TST', 100, [farDates[0]]));
  assert.equal(out._meta.ivRepaired, 0);
  const ivs = new Set(out.data.options.map(o => o.iv));
  assert.deepEqual([...ivs].sort(), [0.30, 0.32]);
});

await t('IV 보정: 한쪽 IV가 비면 다른 쪽으로 채움', () => {
  const opts = [
    { iv: 0.4, _side: 'call', _strike: 100, _exp: 1 },
    { iv: 0,   _side: 'put',  _strike: 100, _exp: 1 },
  ];
  assert.equal(repairIv(opts, 100), 1);
  assert.equal(opts[1].iv, 0.4);
});

await t('요청 형태: expiration=all, mode=cached, Bearer 토큰, 203 허용', async () => {
  let seen;
  globalThis.fetch = async (url, init) => { seen = { url, init }; return fakeResponse(203, mdBody('TST', 100, farDates), { 'x-api-ratelimit-remaining': '9000', 'x-api-ratelimit-limit': '10000' }); };
  const out = await fetchOptionChain('tst');
  assert.match(seen.url, /\/v1\/options\/chain\/TST\/\?/);
  assert.match(seen.url, /expiration=all/);
  assert.match(seen.url, /mode=cached/);
  assert.equal(seen.init.headers.Authorization, 'Bearer test-token-not-real');
  assert.ok(!seen.url.includes('test-token'), '토큰이 URL에 없어야 함');
  assert.equal(out.data.options.length, farDates.length * 10);
  assert.equal(getOptionProviderStatus().creditsLeft, 9000);
});

await t('크레딧 헤더가 없으면 잔여를 0으로 덮어쓰지 않음', async () => {
  globalThis.fetch = async () => fakeResponse(200, mdBody('NOHDR', 100, farDates));
  await fetchOptionChain('NOHDR');
  assert.equal(getOptionProviderStatus().creditsLeft, 9000);
});

await t('MARKETDATA_MODE=live 이면 mode=cached를 붙이지 않음', async () => {
  process.env.MARKETDATA_MODE = 'live';
  let url;
  globalThis.fetch = async (u) => { url = u; return fakeResponse(200, mdBody('TST', 100, farDates)); };
  await fetchOptionChain('TST');
  delete process.env.MARKETDATA_MODE;
  assert.ok(!url.includes('mode=cached'));
});

await t('같은 종목 동시 요청은 한 번만 호출 (캐시 TTL 안)', async () => {
  process.env.OPTIONS_CACHE_TTL_MS = '5000';
  let calls = 0;
  globalThis.fetch = async () => { calls++; await new Promise(r => setTimeout(r, 30)); return fakeResponse(200, mdBody('DUP', 100, farDates)); };
  const [a, b] = await Promise.all([fetchOptionChain('DUP'), fetchOptionChain('DUP')]);
  process.env.OPTIONS_CACHE_TTL_MS = '0';
  assert.equal(calls, 1);
  assert.equal(a, b);
});

await t('실패한 요청은 캐시에 남지 않음', async () => {
  process.env.OPTIONS_CACHE_TTL_MS = '5000';
  let calls = 0;
  globalThis.fetch = async () => { calls++; return calls === 1 ? fakeResponse(401, { s: 'error' }) : fakeResponse(200, mdBody('RETRY401', 100, farDates)); };
  await assert.rejects(fetchOptionChain('RETRY401'), /401/);
  const out = await fetchOptionChain('RETRY401');
  process.env.OPTIONS_CACHE_TTL_MS = '0';
  assert.ok(out.data.options.length > 0);
});

await t('401은 재시도하지 않음', async () => {
  let calls = 0;
  globalThis.fetch = async () => { calls++; return fakeResponse(401, { s: 'error', errmsg: 'bad token' }); };
  await assert.rejects(fetchOptionChain('AUTHX'), /401.*토큰/);
  assert.equal(calls, 1);
});

await t('429는 Retry-After 뒤 재시도해서 성공', async () => {
  let calls = 0;
  globalThis.fetch = async () => { calls++; return calls === 1 ? fakeResponse(429, null, { 'retry-after': '1' }) : fakeResponse(200, mdBody('RL', 100, farDates)); };
  const out = await fetchOptionChain('RL');
  assert.equal(calls, 2);
  assert.ok(out.data.options.length > 0);
});

await t('데이터 없음(no_data/404)은 빈 옵션 → 호출부가 "옵션 데이터 없음" 처리', async () => {
  globalThis.fetch = async () => fakeResponse(404, { s: 'no_data' });
  const out = await fetchOptionChain('ZZZZ');
  assert.deepEqual(out.data.options, []);
});

await t('cached 모드 캐시 없음(204)은 재시도 없이 빈 옵션 + notCached 표시', async () => {
  let calls = 0;
  globalThis.fetch = async () => { calls++; return fakeResponse(204, null); };
  const out = await fetchOptionChain('NOCACHE');
  assert.deepEqual(out.data.options, []);
  assert.equal(out._meta.notCached, true);
  assert.equal(calls, 1);
});

await t('토큰이 없으면 호출 없이 명확한 오류', async () => {
  const tok = process.env.MARKETDATA_TOKEN; delete process.env.MARKETDATA_TOKEN;
  let calls = 0; globalThis.fetch = async () => { calls++; return fakeResponse(200, {}); };
  await assert.rejects(fetchOptionChain('NOTOK'), /MARKETDATA_TOKEN/);
  process.env.MARKETDATA_TOKEN = tok;
  assert.equal(calls, 0);
});

await t('잘못된 심볼은 거부', async () => {
  await assert.rejects(fetchOptionChain('../etc'), /잘못된 심볼/);
  await assert.rejects(fetchOptionChain(''), /잘못된 심볼/);
});

await t('OPTIONS_PROVIDER=cboe 이면 예전 CBOE 경로 (롤백)', async () => {
  process.env.OPTIONS_PROVIDER = 'cboe';
  let url;
  globalThis.fetch = async (u) => { url = u; return { ok: true, status: 200, json: async () => ({ data: { current_price: 1, options: [] } }) }; };
  await fetchOptionChain('SPY');
  process.env.OPTIONS_PROVIDER = 'marketdata';
  assert.match(url, /cdn\.cboe\.com.*\/SPY\.json/);
});

await t('통합: analyzeSymbol이 Marketdata 응답으로 기존과 같은 결과 형태를 만듦', async () => {
  globalThis.fetch = async () => fakeResponse(200, mdBody('TST', 100, [nearDate, ...farDates]));
  const r = await analyzeSymbol('TST');
  assert.ok(r.rows.every(x => x.dte >= 3));
  assert.equal(r.rows.length, farDates.length);
  assert.equal(r.nearRows.length, 1);
  assert.ok(r.callWall && r.vannaMetrics && r.squeeze);
  assert.equal(r.spot, 100);
});

await t('통합: 데이터 없는 종목은 분석에서 명확한 오류', async () => {
  globalThis.fetch = async () => fakeResponse(404, { s: 'no_data' });
  await assert.rejects(analyzeSymbol('NODATA'), /옵션 데이터 없음/);
});

globalThis.fetch = realFetch;
console.log(`\n결과: ${pass} 통과, ${fail} 실패`);
if (fail) process.exit(1);
