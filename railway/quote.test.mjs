// 조회 탭 현재가 테스트 — node railway/quote.test.mjs (네트워크 없음)
import assert from 'node:assert/strict';
import {
  getQuote, parseYahooQuote, parseFinnhubQuote, yahooSymbol, QUOTE_TTL_MS, _clearQuoteCache,
} from './quote.js';

let pass = 0, fail = 0;
async function t(name, fn) {
  _clearQuoteCache();
  try { await fn(); pass++; console.log('  ✓', name); }
  catch (e) { fail++; console.log('  ✗', name, '\n    ', e.message); }
}

const yahooBody = (price, prev = 100, time = 1797523200) =>
  ({ chart: { result: [{ meta: { regularMarketPrice: price, chartPreviousClose: prev, regularMarketTime: time } }] } });

function fake(routes) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    for (const [part, r] of routes) {
      if (url.includes(part)) {
        if (r instanceof Error) throw r;
        return { ok: r.status === 200, status: r.status, json: async () => r.body };
      }
    }
    throw new Error('no route ' + url);
  };
  return { calls, fetchImpl };
}

await t('Yahoo meta에서 가격·전일 종가·시각을 읽는다', () => {
  const q = parseYahooQuote(yahooBody(123.456, 120, 1797523200));
  assert.equal(q.price, 123.46);
  assert.equal(q.prev_close, 120);
  assert.equal(q.market_time, new Date(1797523200 * 1000).toISOString());
  assert.equal(parseYahooQuote({ chart: { result: [] } }), null);
  assert.equal(parseYahooQuote(yahooBody(0)), null);
});

await t('Finnhub 응답을 읽는다', () => {
  const q = parseFinnhubQuote({ c: 50.1, pc: 49, t: 1797523200 });
  assert.equal(q.price, 50.1);
  assert.equal(q.source, 'finnhub');
  assert.equal(parseFinnhubQuote({ c: 0 }), null);
});

await t('BRK.B는 Yahoo에서 BRK-B로 묻는다', () => {
  assert.equal(yahooSymbol('BRK.B'), 'BRK-B');
  assert.equal(yahooSymbol('NVDA'), 'NVDA');
});

await t('Yahoo 성공: 등락률까지 돌려준다', async () => {
  const f = fake([['yahoo', { status: 200, body: yahooBody(110, 100) }]]);
  const r = await getQuote('nvda', { fetchImpl: f.fetchImpl, now: 1000, finnhubKey: '' });
  assert.equal(r.ok, true);
  assert.equal(r.symbol, 'NVDA');
  assert.equal(r.price, 110);
  assert.equal(r.change_pct, 10);
  assert.equal(r.source, 'yahoo');
  assert.ok(f.calls[0].includes('/NVDA?interval=1m&range=1d'));
});

await t('10초 안에 같은 종목은 다시 부르지 않는다', async () => {
  const f = fake([['yahoo', { status: 200, body: yahooBody(110) }]]);
  await getQuote('NVDA', { fetchImpl: f.fetchImpl, now: 1000, finnhubKey: '' });
  await getQuote('NVDA', { fetchImpl: f.fetchImpl, now: 1000 + QUOTE_TTL_MS - 1, finnhubKey: '' });
  assert.equal(f.calls.length, 1);
  await getQuote('NVDA', { fetchImpl: f.fetchImpl, now: 1000 + QUOTE_TTL_MS, finnhubKey: '' });
  assert.equal(f.calls.length, 2);
});

await t('동시에 온 요청은 한 번만 부른다', async () => {
  const f = fake([['yahoo', { status: 200, body: yahooBody(110) }]]);
  const [a, b] = await Promise.all([
    getQuote('AMD', { fetchImpl: f.fetchImpl, now: 5, finnhubKey: '' }),
    getQuote('AMD', { fetchImpl: f.fetchImpl, now: 6, finnhubKey: '' }),
  ]);
  assert.equal(f.calls.length, 1);
  assert.equal(a.price, b.price);
});

await t('Finnhub 키 있음: Finnhub를 먼저 쓰고 Yahoo는 부르지 않는다', async () => {
  const f = fake([['yahoo', { status: 200, body: yahooBody(110) }], ['finnhub', { status: 200, body: { c: 99, pc: 100, t: 1 } }]]);
  const r = await getQuote('TSLA', { fetchImpl: f.fetchImpl, now: 1, finnhubKey: 'k' });
  assert.equal(r.ok, true);
  assert.equal(r.source, 'finnhub');
  assert.equal(r.change_pct, -1);
  assert.equal(f.calls.length, 1);
  assert.ok(f.calls[0].includes('finnhub.io') && f.calls[0].includes('symbol=TSLA'));
});

await t('Finnhub 실패: Yahoo로 받는다', async () => {
  const f = fake([['finnhub', { status: 429, body: {} }], ['yahoo', { status: 200, body: yahooBody(110, 100) }]]);
  const r = await getQuote('TSLA', { fetchImpl: f.fetchImpl, now: 1, finnhubKey: 'k' });
  assert.equal(r.ok, true);
  assert.equal(r.source, 'yahoo');
  assert.equal(f.calls.length, 2);
});

await t('둘 다 실패하면 502, 다음 요청 때 다시 시도', async () => {
  const f = fake([['yahoo', new Error('boom')]]);
  const r = await getQuote('TSLA', { fetchImpl: f.fetchImpl, now: 1, finnhubKey: '' });
  assert.equal(r.ok, false);
  assert.equal(r.status, 502);
  assert.match(r.error, /boom/);
  await getQuote('TSLA', { fetchImpl: f.fetchImpl, now: 2, finnhubKey: '' });
  assert.equal(f.calls.length, 2);
});

await t('잘못된 티커는 부르지 않고 400', async () => {
  const f = fake([]);
  const r = await getQuote('../etc', { fetchImpl: f.fetchImpl, now: 1 });
  assert.equal(r.status, 400);
  assert.equal(f.calls.length, 0);
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
