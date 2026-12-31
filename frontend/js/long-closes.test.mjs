// 1년 종가 테스트 — node frontend/js/long-closes.test.mjs
globalThis.window = undefined;
import { closesFromCandles, fetchLongCloses } from './long-closes.js';

let passed = 0, failed = 0;
function assert(name, cond, info = '') { if (cond) { passed++; console.log('  ✓', name); } else { failed++; console.log('  ✗', name, info); } }

const candles = Array.from({ length: 365 }, (_, i) => ({ time: `d${i}`, close: 100 + i }));
const c = closesFromCandles({ candles });
assert('최근 253개 종가만', c.length === 253 && c[252] === 464 && c[0] === 212);
assert('빈 응답이면 null', closesFromCandles({ candles: [] }) === null && closesFromCandles(null) === null);

let calls = 0;
const ok = async () => { calls++; return { ok: true, json: async () => ({ candles }) }; };
const a = await fetchLongCloses('spy', { fetchImpl: ok, now: 1000 });
const b = await fetchLongCloses('SPY', { fetchImpl: ok, now: 2000 });
assert('같은 종목은 1시간 동안 한 번만 받음', a.length === 253 && b === a && calls === 1);
const bad = await fetchLongCloses('QQQ', { fetchImpl: async () => ({ ok: false }), now: 1000 });
assert('실패하면 null', bad === null);
await new Promise(r => setTimeout(r, 0));
const again = await fetchLongCloses('QQQ', { fetchImpl: ok, now: 1500 });
assert('실패는 캐시하지 않고 다음에 다시 받음', again?.length === 253);

console.log(`\n결과: ${passed} 통과, ${failed} 실패`);
if (failed) process.exit(1);
