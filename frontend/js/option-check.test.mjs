// 옵션 한 개 점검 테스트 — node frontend/js/option-check.test.mjs
globalThis.window = undefined;
import { bs, normCdf, checkOption, fairVerdict, optionInputFromLookup, defaultCheckExpiry, nearestStrike, renderOptionCheck } from './option-check.js';

let passed = 0, failed = 0;
function assert(name, cond, info = '') { if (cond) { passed++; console.log('  ✓', name); } else { failed++; console.log('  ✗', name, info); } }
const near = (a, b, tol) => a != null && Math.abs(a - b) <= tol;

console.log('[블랙숄즈]');
assert('N(0) = 0.5, N(1.96) ≈ 0.975', near(normCdf(0), 0.5, 1e-7) && near(normCdf(1.96), 0.975, 1e-4));
const c = bs('C', 100, 100, 1, 0.2), p = bs('P', 100, 100, 1, 0.2);
assert('콜 교과서 값 10.45', near(c.price, 10.4506, 1e-3), c.price);
assert('풋 교과서 값 5.57', near(p.price, 5.5735, 1e-3), p.price);
assert('풋콜 패리티 C − P = S − K·e^(−rT)', near(c.price - p.price, 100 - 100 * Math.exp(-0.05), 1e-6));
assert('델타: 콜 0.637, 풋 = 콜 − 1', near(c.delta, 0.6368, 1e-3) && near(p.delta, c.delta - 1, 1e-12));
assert('베가: IV 1포인트당 0.375', near(c.vega, 0.3752, 1e-3), c.vega);
assert('만기 지나면 내재가치', bs('P', 90, 100, 0, 0.3).price === 10 && bs('C', 90, 100, 0, 0.3).price === 0);

console.log('[점검] 마켓메이커 강의 예시 (NVDA 141.83, 125 풋, 57일)');
const T = 57 / 365;
const r = checkOption({ spot: 141.83, strike: 125, type: 'P', T, iv: 0.5, atmIv: 0.47, bid: 3.85, ask: 4.0, rv21: 0.68, rv1y: 0.53 });
assert('중간가 3.925, 스프레드 약 4%', near(r.mid, 3.925, 1e-9) && near(r.spreadPct, 0.038, 0.001) && !r.wide);
assert('IV 50% vs ATM 47% → +3pt', near(r.ivDiff, 0.03, 1e-9));
assert('125 아래로 끝날 확률 약 28%', near(r.probItm, 0.28, 0.01), r.probItm);
assert('공정가: 21일 68% → 약 $7.0, 1년 53% → 약 $4.4 (강의 7.05, 4.44)', near(r.fair21, 7.05, 0.1) && near(r.fair1y, 4.44, 0.1), `${r.fair21} ${r.fair1y}`);
assert('시장가가 두 기준보다 쌈 → cheap', r.verdict.key === 'cheap');
assert('행사가는 기대 변동폭 안', r.em.inside && r.em.lo < 125);
assert('풋 델타: 오르면 0에 가까워지고 내리면 커짐', r.deltaUp > r.delta && r.deltaDown < r.delta && r.delta < 0);
assert('IV 1포인트 값 = 베가 × 100', near(r.vega.perPoint, bs('P', 141.83, 125, T, 0.5).vega * 100, 1e-9));
assert('IV +10pt 이익, −10pt 손실 (산 사람 기준)', r.vega.up10 > 0 && r.vega.down10 < 0);
assert('IV ±10pt 손익 ≈ 베가 × 10 (볼록성 때문에 오를 때 조금 더)', near(r.vega.up10, r.vega.perPoint * 10, 25) && r.vega.up10 > -r.vega.down10);

const noQ = checkOption({ spot: 100, strike: 100, type: 'C', T: 0.1, iv: 0.3 });
assert('호가 없으면 IV로 계산한 값을 시장가로', !noQ.marketFromQuote && near(noQ.market, noQ.modelPrice, 1e-12) && noQ.mid === null);
assert('실현변동성 없으면 공정가 판정 none', noQ.verdict.key === 'none' && noQ.fair21 === null);
const wide = checkOption({ spot: 100, strike: 100, type: 'C', T: 0.1, iv: 0.3, bid: 1.0, ask: 1.4 });
assert('스프레드 10% 넘으면 넓음', wide.wide === true);
assert('IV나 기간이 없으면 null', checkOption({ spot: 100, strike: 100, type: 'C', T: 0, iv: 0.3 }) === null && checkOption({ spot: 100, strike: 100, type: 'C', T: 0.1, iv: 0 }) === null);

console.log('[판정]');
assert('두 기준 모두 5% 넘게 비쌈 → rich', fairVerdict(5, 4, 4.5).key === 'rich');
assert('5% 안이면 fair', fairVerdict(5, 4.9, 5.1).key === 'fair');
assert('한쪽 비쌈, 한쪽 쌈 → mixed', fairVerdict(5, 7, 4).key === 'mixed');
assert('한쪽만 있으면 그것으로', fairVerdict(5, null, 6).key === 'cheap');

console.log('[조회 응답에서 입력 만들기]');
const DAY = 86400000, NOW = Date.UTC(2026, 11, 22, 15);
const closes = Array.from({ length: 45 }, (_, i) => ({ date: `d${i}`, close: 100 * (1 + 0.01 * (i % 2)) }));
const long = Array.from({ length: 253 }, (_, i) => 100 * (1 + 0.02 * (i % 2)));
const body = {
  spot: 101,
  closes, closes_1y: long,
  expirations: {
    '2026-12-24': { dte: 2, atm_iv: 0.5, strikes: [{ strike: 100, call_iv: 0.5, put_iv: 0.55 }] },
    '2027-01-15': { dte: 24, atm_iv: 0.4, expiry_type: 'monthly', strikes: [
      { strike: 95, call_iv: 0.42, put_iv: 0.45, call_bid: 7, call_ask: 7.4, put_bid: 1.1, put_ask: 1.2, quote_off: true },
      { strike: 100, call_iv: 0.40, put_iv: 0.41, avg_iv: 0.405 },
      { strike: 105, call_iv: null, put_iv: null, avg_iv: 0.39 },
    ] },
  },
};
assert('기본 만기: 30일에 가까운 만기(7일 이상)', defaultCheckExpiry(body.expirations) === '2027-01-15');
assert('기본 행사가: 현재가에 가장 가까운', nearestStrike(body.expirations['2027-01-15'], 101) === 100);
const inP = optionInputFromLookup(body, '2027-01-15', 95, 'P', NOW);
assert('풋은 put_iv·풋 호가', inP.iv === 0.45 && inP.bid === 1.1 && inP.ask === 1.2 && inP.quoteOff === true);
assert('ATM IV는 그 만기 값', inP.atmIv === 0.4);
assert('남은 기간은 만기 마감 시각까지', near(inP.T * 365, 24.25, 0.01), inP.T * 365);
assert('21일·1년 실현변동성 둘 다', inP.rv21 > 0 && inP.rv1y > 0 && inP.rv1y > inP.rv21);
const inC = optionInputFromLookup(body, '2027-01-15', 105, 'C', NOW);
assert('콜 IV가 없으면 평균 IV로', inC.iv === 0.39 && inC.bid === null);
const old = optionInputFromLookup({ ...body, closes_1y: undefined }, '2027-01-15', 100, 'C', NOW);
assert('예전 캐시 응답(closes_1y 없음)이면 1년 칸은 비움', old.rv1y === null && old.rv21 > 0);

console.log('[화면]');
const listeners = [];
const el = { innerHTML: '', querySelector: () => ({ addEventListener: (...a) => listeners.push(a) }), querySelectorAll: () => [] };
renderOptionCheck(el, body, 'XYZ');
assert('카드에 7단계와 공정가가 나옴', el.innerHTML.includes('호가') && el.innerHTML.includes('만기 내가격 확률') && el.innerHTML.includes('IV 1포인트당') && el.innerHTML.includes('공정가'));
assert('만기·행사가 고르기', el.innerHTML.includes('data-oc="expiry"') && el.innerHTML.includes('data-oc="strike"'));
renderOptionCheck(el, { spot: 100, expirations: {} }, 'ABC');
assert('만기가 없으면 안내', el.innerHTML.includes('점검할 만기가 없습니다'));

console.log(`\n결과: ${passed} 통과, ${failed} 실패`);
if (failed) process.exit(1);
