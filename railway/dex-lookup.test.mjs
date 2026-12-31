// 조회 탭 계산 테스트 — node railway/dex-lookup.test.mjs (네트워크 없음)
import assert from 'node:assert/strict';
import {
  buildExpirations, isRegularQuote, lookupSymbolDex, normalizeLookupSymbol,
  LOOKUP_MAX_DTE, LOOKUP_STRIKE_PCT,
} from './dex-lookup.js';
import { calcGreeks } from './vanna_analyzer.js';

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ✓', name); }
  catch (e) { fail++; console.log('  ✗', name, '\n    ', e.message); }
}

const DAY = 86_400_000;
const now = Date.now();
const ymd = ms => new Date(ms).toISOString().slice(0, 10);
const occ = (root, date, type, strike) =>
  `${root}${date.slice(2, 4)}${date.slice(5, 7)}${date.slice(8, 10)}${type}${String(Math.round(strike * 1000)).padStart(8, '0')}`;

const SPOT = 200;
const d10 = ymd(now + 10 * DAY), d40 = ymd(now + 40 * DAY), d400 = ymd(now + 400 * DAY);

// CBOE 행 형태 (option-chain.js 반환 형태)
function chain(root, dates, strikes, { callOI = 100, putOI = 50, iv = 0.4 } = {}) {
  const out = [];
  for (const d of dates) for (const k of strikes) {
    out.push({ option: occ(root, d, 'C', k), iv, open_interest: callOI, volume: 5 });
    out.push({ option: occ(root, d, 'P', k), iv, open_interest: putOI,  volume: 5 });
  }
  return out;
}

await t('ATM 호가 스프레드: 현재가에 가장 가까운 행사가의 콜·풋 (매도−매수)/중간값 평균, 호가 없으면 null', () => {
  // ATM 200: 콜 1.90/2.10 (10%), 풋 2.85/3.15 (10%)
  const rows = chain('XYZ', [d10], [190, 200, 210]).map(o => {
    if (!o.option.endsWith('00200000')) return o;
    const isCall = o.option.charAt(9) === 'C';
    return isCall ? { ...o, bid: 1.9, ask: 2.1 } : { ...o, bid: 2.85, ask: 3.15 };
  });
  const ex = buildExpirations(rows, SPOT);
  const sp = ex[d10].atm_spread_pct;
  assert.ok(Math.abs(sp - 0.1) < 1e-4, `spread ${sp}`);
  const noQuote = buildExpirations(chain('XYZ', [d10], [190, 200, 210]), SPOT);
  assert.equal(noQuote[d10].atm_spread_pct, null);
});

await t('ATM 스프레드: 가까운 행사가 5개 중간값, 달러 폭도 같이', () => {
  // 행사가 7개 중 현재가 200에 가까운 5개(190~210)만. 210은 넓은 호가(이상치)라 중간값엔 안 끌려감
  const q = { 190: [3.0, 3.1], 195: [2.5, 2.6], 200: [2.0, 2.1], 205: [1.5, 1.6], 210: [0.5, 1.5], 180: [9, 19], 220: [9, 19] };
  const rows = chain('XYZ', [d10], [180, 190, 195, 200, 205, 210, 220]).map(o => {
    const k = Number(o.option.slice(-8)) / 1000;
    const [bid, ask] = q[k];
    return { ...o, bid, ask };
  });
  const e = buildExpirations(rows, SPOT)[d10];
  assert.equal(e.atm_spread_status, 'ok');
  assert.ok(Math.abs(e.atm_spread_abs - 0.1) < 1e-6, `abs ${e.atm_spread_abs}`);
  assert.ok(e.atm_spread_pct > 0.03 && e.atm_spread_pct < 0.05, `pct ${e.atm_spread_pct}`);
});

await t('정규장 밖 호가는 스프레드 판정에 안 씀 (보류)', () => {
  const sat = Date.UTC(2026, 11, 19, 15, 0);       // 토요일
  const fri1559 = Date.UTC(2026, 11, 18, 20, 59);  // 금요일 15:59 ET
  const fri1100 = Date.UTC(2026, 11, 18, 16, 0);   // 금요일 11:00 ET
  assert.equal(isRegularQuote(sat), false);
  assert.equal(isRegularQuote(fri1559), false);
  assert.equal(isRegularQuote(fri1100), true);
  const rows = chain('XYZ', [d10], [190, 200, 210]).map(o => ({ ...o, bid: 1.0, ask: 1.4, quote_ms: fri1559 }));
  const off = buildExpirations(rows, SPOT)[d10];
  assert.equal(off.atm_spread_status, 'off_hours');
  assert.equal(off.atm_spread_pct, null);
  const on = buildExpirations(rows.map(o => ({ ...o, quote_ms: null })), SPOT, { quoteMs: fri1100 })[d10];
  assert.equal(on.atm_spread_status, 'ok');
});

await t('티커 정규화: 소문자·공백 허용, 이상한 값은 거부', () => {
  assert.equal(normalizeLookupSymbol(' nvda '), 'NVDA');
  assert.equal(normalizeLookupSymbol('brk.b'), 'BRK.B');
  assert.equal(normalizeLookupSymbol('BF-B'), 'BF-B');
  for (const bad of ['', '../x', 'TOOLONGX', '1ABC', 'A B', null]) {
    assert.equal(normalizeLookupSymbol(bad), null, String(bad));
  }
});

await t('Market 탭과 같은 형식: 만기별 { strikes, flip_strike, dte, atm_iv, iv_skew }', () => {
  const ex = buildExpirations(chain('ABC', [d10, d40], [180, 190, 200, 210, 220]), SPOT);
  assert.deepEqual(Object.keys(ex), [d10, d40]);
  const e = ex[d10];
  assert.ok(Array.isArray(e.strikes) && e.strikes.length === 5);
  for (const k of ['flip_strike', 'dte', 'expiry_type', 'atm_iv', 'otm_call_iv', 'otm_put_iv', 'iv_skew']) {
    assert.ok(k in e, k);
  }
  assert.equal(typeof e.dte, 'number');
  assert.equal(e.atm_iv, 0.4);
  assert.equal(e.iv_skew, 0);
  const s = e.strikes[0];
  for (const k of ['strike', 'expiry', 'callOI', 'putOI', 'avg_iv', 'dex', 'gex', 'vanna', 'charm']) {
    assert.ok(k in s, k);
  }
});

await t('그릭스 식이 calculateAndStore와 같음 (DEX·GEX·Vanna·Charm, 단위 백만)', () => {
  const ex = buildExpirations(chain('ABC', [d40], [200], { callOI: 300, putOI: 100, iv: 0.5 }), SPOT);
  const s = ex[d40].strikes[0];
  const g = calcGreeks(SPOT, 200, ex[d40].dte, 0.5);
  const net = 300 - 100;
  const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} vs ${b}`);
  close(s.dex,       (g.delta * 300 + (g.delta - 1) * 100) * 100 / 1e6);   // 풋 델타 = N(d1) − 1
  close(s.level_dex, g.delta * net * 100 / 1e6);                           // 벽·플립용 지표
  close(s.gex,   net * g.gamma * 100 * SPOT / 1e6);
  close(s.vanna, g.vanna * net * 100 * SPOT / 1e6);
  close(s.charm, g.charm * net * 100 / 1e6);
});

await t(`만기 ${LOOKUP_MAX_DTE}일·행사가 ±${LOOKUP_STRIKE_PCT * 100}% 밖은 버림`, () => {
  const ex = buildExpirations(chain('ABC', [d10, d400], [100, 150, 200, 250, 300]), SPOT);
  assert.deepEqual(Object.keys(ex), [d10]);
  assert.deepEqual(ex[d10].strikes.map(s => s.strike), [150, 200, 250]);
});

await t('OI·거래량이 모두 0이거나 IV가 없는 행은 버림', () => {
  const rows = [
    { option: occ('ABC', d10, 'C', 200), iv: 0.3, open_interest: 0, volume: 0 },
    { option: occ('ABC', d10, 'P', 200), iv: 0,   open_interest: 10, volume: 0 },
    { option: occ('ABC', d10, 'C', 210), iv: 0.3, open_interest: 0, volume: 7 },
  ];
  const ex = buildExpirations(rows, SPOT);
  assert.deepEqual(ex[d10].strikes.map(s => s.strike), [210]);
  assert.equal(ex[d10].strikes[0].callOI, 7);  // OI 없으면 거래량으로 대신
});

await t('조회: 정상 응답에 spot·데이터 시각·만기 포함', async () => {
  const updatedMs = now - 60_000;
  const r = await lookupSymbolDex('abc', {
    fetchChain: async (sym) => {
      assert.equal(sym, 'ABC');
      return { data: { current_price: SPOT, options: chain('ABC', [d10], [190, 200, 210]) }, _meta: { provider: 'marketdata', updatedMs } };
    },
    fetchCloses: async () => Array.from({ length: 60 }, (_, i) => ({ date: ymd(now - (60 - i) * DAY), close: 100 + i })),
  });
  assert.equal(r.ok, true);
  assert.equal(r.symbol, 'ABC');
  assert.equal(r.spot, SPOT);
  assert.equal(r.data_updated_at, new Date(updatedMs).toISOString());
  assert.deepEqual(Object.keys(r.expirations), [d10]);
  assert.equal(r.closes.length, 45);               // 최근 45일만
  assert.equal(r.closes[44].close, 159);
  assert.equal(r.closes_1y.length, 60);            // 1년치(253개)보다 적으면 있는 만큼, 숫자만
  assert.equal(r.closes_1y[59], 159);
});

await t('조회: closes_1y는 최근 253개 종가 숫자 (45일 closes는 그대로)', async () => {
  const r = await lookupSymbolDex('ABC', {
    fetchChain: async () => ({ data: { current_price: SPOT, options: chain('ABC', [d10], [200]) }, _meta: {} }),
    fetchCloses: async () => Array.from({ length: 365 }, (_, i) => ({ date: ymd(now - (365 - i) * DAY), close: 100 + i })),
  });
  assert.equal(r.closes.length, 45);
  assert.equal(r.closes_1y.length, 253);
  assert.equal(r.closes_1y[252], 464);
  assert.equal(r.closes_1y[0], 212);
});

await t('조회: 종가를 못 받아도 조회는 성공 (closes = null)', async () => {
  const r = await lookupSymbolDex('ABC', {
    fetchChain: async () => ({ data: { current_price: SPOT, options: chain('ABC', [d10], [200]) }, _meta: {} }),
    fetchCloses: async () => { throw new Error('TwelveData HTTP 429'); },
  });
  assert.equal(r.ok, true);
  assert.equal(r.closes, null);
});

await t('판단 화면용 필드: 실제 OI(거래량 대체 없음)와 콜·풋 IV 따로', async () => {
  const opts = [
    { option: occ('ABC', d10, 'C', 200), iv: 0.30, open_interest: 50, volume: 3 },
    { option: occ('ABC', d10, 'P', 200), iv: 0.40, open_interest: 0,  volume: 9 },
  ];
  const s = buildExpirations(opts, SPOT)[d10].strikes[0];
  assert.equal(s.call_oi, 50);
  assert.equal(s.put_oi, 0);         // Market 탭용 putOI는 거래량 9로 대신하지만 판단용은 0
  assert.equal(s.putOI, 9);
  assert.equal(s.call_iv, 0.3);
  assert.equal(s.put_iv, 0.4);
  assert.equal(s.avg_iv, 0.35);
});

await t('조회: 잘못된 티커는 공급자를 부르지 않고 400', async () => {
  let called = false;
  const r = await lookupSymbolDex('../etc', { fetchChain: async () => { called = true; } });
  assert.equal(r.status, 400);
  assert.equal(called, false);
});

await t('조회: 캐시에 없음(204)·옵션 없음·공급자 오류를 구분', async () => {
  const notCached = await lookupSymbolDex('ABC', {
    fetchChain: async () => ({ data: { current_price: null, options: [] }, _meta: { noData: true, notCached: true } }),
  });
  assert.equal(notCached.reason, 'not_cached');
  assert.equal(notCached.status, 404);

  const none = await lookupSymbolDex('ABC', {
    fetchChain: async () => ({ data: { current_price: null, options: [] }, _meta: { noData: true } }),
  });
  assert.equal(none.reason, 'no_options');

  const err = await lookupSymbolDex('ABC', { fetchChain: async () => { throw new Error('Marketdata HTTP 402 ABC'); } });
  assert.equal(err.reason, 'provider_error');
  assert.equal(err.status, 502);
  assert.match(err.error, /402/);
});

await t('옵션 점검 카드용 호가: 행사가별 콜·풋 매수·매도, 정규장 밖 호가도 남기고 quote_off 표시', () => {
  const fri1100 = Date.parse('2026-12-18T16:00:00Z'), fri1700 = Date.parse('2026-12-18T22:00:00Z');
  const rows = chain('XYZ', [d10], [200]).map(o => o.option.charAt(9) === 'C'
    ? { ...o, bid: 1.9, ask: 2.1, quote_ms: fri1100 } : { ...o, bid: 2.8, ask: 3.2, quote_ms: fri1100 });
  const s = buildExpirations(rows, SPOT)[d10].strikes[0];
  assert.deepEqual([s.call_bid, s.call_ask, s.put_bid, s.put_ask, s.quote_off], [1.9, 2.1, 2.8, 3.2, false]);
  const off = buildExpirations(rows.map(o => ({ ...o, quote_ms: fri1700 })), SPOT)[d10];
  assert.equal(off.strikes[0].call_bid, 1.9);
  assert.equal(off.strikes[0].quote_off, true);
  assert.equal(off.atm_spread_status, 'off_hours');   // ATM 스프레드 판정은 예전처럼 정규장 호가만
  const none = buildExpirations(chain('XYZ', [d10], [200]), SPOT)[d10].strikes[0];
  assert.equal(none.call_bid, null);
});

console.log(`\n결과: ${pass} 통과, ${fail} 실패`);
if (fail) process.exit(1);
