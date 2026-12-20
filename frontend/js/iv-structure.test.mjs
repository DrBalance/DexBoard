// IV 구조 테스트 — node frontend/js/iv-structure.test.mjs
globalThis.window = undefined;
import { termPoints, ivSummary, smileRows, defaultSmileExpiry, renderIvStructure } from './iv-structure.js';

let passed = 0, failed = 0;
function assert(name, cond, info = '') { if (cond) { passed++; console.log('  ✓', name); } else { failed++; console.log('  ✗', name, info); } }

const strikes = []; for (let k = 80; k <= 120; k += 5) strikes.push({ strike: k, call_iv: 0.40 + (k - 100) * -0.002, put_iv: 0.42 + (100 - k) * 0.004 });
const exps = {
  '2026-12-24': { dte: 4, atm_iv: 0.70, iv_skew: -0.05, expiry_type: 'weekly', strikes },
  '2027-01-15': { dte: 26, atm_iv: 0.42, iv_skew: -0.10, expiry_type: 'monthly', strikes },
  '2027-02-19': { dte: 61, atm_iv: 0.40, iv_skew: -0.08, expiry_type: 'monthly', strikes },
  '2027-01-08': { dte: 19, atm_iv: 0.44, iv_skew: -0.12, expiry_type: 'weekly', strikes },
};
const pts = termPoints(exps);
assert('만기 점: 남은 일수 순', pts.map(p => p.dte).join(',') === '4,19,26,61');
const s = ivSummary(pts);
assert('30일 IV 보간 (26일과 61일 사이)', s.iv30 > 0.40 && s.iv30 < 0.43, `${s.iv30}`);
assert('가까운 만기 IV가 30일보다 25% 넘게 높으면 이벤트 의심', s.event === true && s.front.date === '2026-12-24');
assert('30일 > 긴 만기면 역전', s.inverted === true && s.long.date === '2027-02-19');
assert('30일 근처 스큐 = 26일 만기', s.skew30.date === '2027-01-15');
assert('스마일 기본 만기: 30일에 가까운 월물', defaultSmileExpiry(pts) === '2027-01-15');
const sm = smileRows(exps['2027-01-15'], 100);
assert('스마일: 현재가 ±15% 행사가만', sm.length === 7 && sm[0].strike === 85 && sm[6].strike === 115);

const calm = ivSummary(termPoints({ ...exps, '2026-12-24': { ...exps['2026-12-24'], atm_iv: 0.43 } }));
assert('가까운 만기가 차분하면 이벤트 아님', calm.event === false);

const el = { innerHTML: '', clientWidth: 600, querySelectorAll: () => [] };
renderIvStructure(el, { spot: 100, expirations: exps }, 'XYZ');
const txt = el.innerHTML.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
assert('화면: 요약·세 그림이 그려짐', /30일 IV/.test(txt) && /이벤트 의심/.test(txt) && /역전/.test(txt) && (el.innerHTML.match(/<svg/g) ?? []).length === 3, txt.slice(0, 300));
const one = { innerHTML: '', clientWidth: 600, querySelectorAll: () => [] };
renderIvStructure(one, { spot: 100, expirations: { '2027-01-15': exps['2027-01-15'] } }, 'XYZ');
assert('만기가 하나뿐이면 안내만', /모자라/.test(one.innerHTML));

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
