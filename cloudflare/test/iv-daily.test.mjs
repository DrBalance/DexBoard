// iv_daily 요약 테스트 — node cloudflare/test/iv-daily.test.mjs
import assert from 'node:assert/strict';
import { summarizeIv, cmIv } from '../src/iv-daily.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ✓', name); }
  catch (e) { fail++; console.log('  ✗', name, '\n    ', e.message); }
}

t('30일 IV: 앞뒤 만기 총분산 보간', () => {
  const v = cmIv([{ dte: 20, atm_iv: 0.30 }, { dte: 40, atm_iv: 0.40 }], 30);
  const want = Math.sqrt((0.09 * 20 + (0.16 * 40 - 0.09 * 20) * 0.5) / 30);
  assert.ok(Math.abs(v - want) < 1e-9, `${v}`);
});

t('요약: 가장 가까운 만기(2일 이상)와 30일에 가까운 만기 스큐', () => {
  const s = summarizeIv([
    { dte: 1, atm_iv: 0.9, iv_skew: 0.5 },
    { dte: 4, atm_iv: 0.6, iv_skew: 0.2 },
    { dte: 25, atm_iv: 0.4, iv_skew: -0.10 },
    { dte: 46, atm_iv: 0.38, iv_skew: -0.05 },
  ]);
  assert.equal(s.front_dte, 4);
  assert.equal(s.iv_front, 0.6);
  assert.equal(s.skew, -0.1);
  assert.ok(s.iv30 > 0.38 && s.iv30 < 0.4);
});

t('7일 이상 만기가 없으면 요약 없음', () => {
  assert.equal(summarizeIv([{ dte: 3, atm_iv: 0.5 }]), null);
});

console.log(`\n결과: ${pass} 통과, ${fail} 실패`);
if (fail) process.exit(1);
