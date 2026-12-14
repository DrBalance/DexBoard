// 판단 틀 순수 함수 테스트 — 실행: node --test cloudflare/test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PARAM_SPECS, DEFAULT_PARAMS, validateParam, neighborValues, mergeParams, classifyRegime, vannaGate,
  scoreWeek, scoreVanna, evaluateTriggers, wilson, signTest, calibrate, dailyBreakdown, bugFlags,
} from '../src/judgment-core.js';

// 문서 예시(12/14 주): 현재가 680, G 671, 가중 GEX 양수, VIX 15.2로 5일 하락, 12/18 만기까지 4일
const BASE = {
  spot: 680, g_flip: 671, gex_weighted: 120, gex_weighted_prev: 130,
  vix_closes: [17.0, 16.6, 16.1, 15.9, 15.5, 15.2], days_to_opex: 4,
  vanna_weighted: 900, otm_put_iv: 0.21, atm_iv: 0.15, expected_iv_change: -0.02,
};

test('기본값은 모두 자기 범위 안에 있고 서로 모순되지 않음', () => {
  for (const s of PARAM_SPECS) {
    assert.ok(validateParam(s.key, s.default).ok, s.key);
    assert.ok(s.step > 0 && s.min < s.max, s.key);
  }
  assert.equal(Object.keys(DEFAULT_PARAMS).length, PARAM_SPECS.length);
});

test('validateParam: 범위·정수·관계 검사', () => {
  assert.equal(validateParam('g_distance_pct', 5).ok, false);
  assert.equal(validateParam('vix_lookback_days', 4.5).ok, false);
  assert.equal(validateParam('nope', 1).ok, false);
  assert.equal(validateParam('compress_ratio_max', 1.6, { ...DEFAULT_PARAMS, expand_ratio_min: 1.6 }).ok, false);
  assert.equal(validateParam('vanna_dte_min', 7, { ...DEFAULT_PARAMS, vanna_dte_max: 7 }).ok, false);
  assert.deepEqual(validateParam('g_distance_pct', '1.5'), { ok: true, value: 1.5 });
});

test('neighborValues: ±1 스텝만, 범위 끝에서는 한쪽만', () => {
  assert.deepEqual(neighborValues('g_distance_pct', DEFAULT_PARAMS), [0.75, 1.25]);
  assert.deepEqual(neighborValues('g_distance_pct', { ...DEFAULT_PARAMS, g_distance_pct: 3 }), [2.75]);
  assert.deepEqual(neighborValues('put_iv_premium_min', DEFAULT_PARAMS), [0.035, 0.045]);
});

test('mergeParams: 모르는 키와 숫자 아닌 값은 버림', () => {
  const p = mergeParams({ g_distance_pct: 1.5, junk: 3, vix_flat_pct: 'x' });
  assert.equal(p.g_distance_pct, 1.5);
  assert.equal(p.vix_flat_pct, DEFAULT_PARAMS.vix_flat_pct);
  assert.equal(p.junk, undefined);
});

test('문서 예시 주는 압축', () => {
  const r = classifyRegime(BASE);
  assert.equal(r.regime, 'compression', r.reasons.join(' / '));
  assert.equal(r.checks.vix_dir, 'down');
});

test('파라미터를 바꾸면 판정이 바뀜: G 거리 1.5%면 1.34% 위는 해제', () => {
  const r = classifyRegime(BASE, { ...DEFAULT_PARAMS, g_distance_pct: 1.5 });
  assert.equal(r.regime, 'release');
  assert.ok(r.reasons.some(x => x.includes('이내')));
});

test('지지창 밖이면 해제, GEX 급감이면 해제', () => {
  assert.equal(classifyRegime({ ...BASE, days_to_opex: 25 }).regime, 'release');
  assert.equal(classifyRegime({ ...BASE, gex_weighted_prev: 300 }).regime, 'release');
});

test('확대: G 아래 + GEX 음수 + VIX 상승 (+ 풋 IV 상승)', () => {
  const up = [14, 14.5, 15, 16, 17.5, 19];
  assert.equal(classifyRegime({ ...BASE, spot: 660, gex_weighted: -50, vix_closes: up }).regime, 'expansion');
  assert.equal(classifyRegime({ ...BASE, spot: 660, gex_weighted: -50, vix_closes: up, put_iv_change: -0.01 }).regime, 'release');
});

test('되돌림: 이벤트 직후 + VIX 하락 + G 재탈환', () => {
  const r = classifyRegime({ ...BASE, recent_event_days_ago: 1, spot_was_below_g: true });
  assert.equal(r.regime, 'reversion');
  // 이벤트가 범위 밖이고 VIX 고점 대비 하락(10.6%)도 기준(15%)에 못 미치면 되돌림 아님
  assert.equal(classifyRegime({ ...BASE, recent_event_days_ago: 4, spot_was_below_g: true }, { ...DEFAULT_PARAMS, reversion_vix_drop_pct: 15 }).regime, 'compression');
});

test('필수값이 없으면 해제 + incomplete', () => {
  const r = classifyRegime({ spot: 680 });
  assert.equal(r.regime, 'release');
  assert.equal(r.checks.incomplete, true);
});

test('바나 관문: 관문 수와 흐름 방향', () => {
  const g = vannaGate(BASE);
  assert.equal(g.gates.time_left.pass, true);
  assert.equal(g.gates.put_iv.pass, true);           // 0.06 ≥ 0.04
  assert.equal(g.passed >= 2, true);
  assert.equal(g.use, true);
  assert.equal(g.expected_flow, 'dealer_sell');      // 900 × (−0.02) < 0
  const strict = vannaGate(BASE, { ...DEFAULT_PARAMS, vanna_gates_required: 4 });
  assert.equal(strict.use, strict.passed === 4);
  const noData = vannaGate({ spot: 680 });
  assert.equal(noData.use, false);
  assert.equal(noData.gates.flow_size.missing, true);
});

test('주간 채점: 문서 예시 실현 비율 ≈ 0.83 → 압축 적중', () => {
  const s = scoreWeek(BASE, { high: 686, low: 674.1, close: 683, vix_end: 14.8 }, 'compression');
  assert.ok(Math.abs(s.implied_sigma - 14.33) < 0.05, String(s.implied_sigma));
  assert.ok(Math.abs(s.realized_ratio - 0.83) < 0.01, String(s.realized_ratio));
  assert.equal(s.hit, true);
  assert.equal(scoreWeek(BASE, { high: 686, low: 674.1 }, 'expansion').hit, false);
  assert.equal(scoreWeek(BASE, { high: 686 }, 'compression').scorable, false);
});

test('채점 기준 파라미터가 채점에 쓰임', () => {
  const o = { high: 686, low: 674.1 };
  assert.equal(scoreWeek(BASE, o, 'compression', { ...DEFAULT_PARAMS, compress_ratio_max: 0.9 }).hit, true);
  assert.equal(scoreWeek(BASE, { high: 692, low: 674 }, 'compression', { ...DEFAULT_PARAMS, compress_ratio_max: 1.2 }).hit, false);
});

test('바나 채점: 실제 IV 변화 × 노출 방향과 가격 방향 비교', () => {
  // VIX 하락(−0.4) × 바나 900 → 음수 = 딜러 매도, 가격 상승이면 빗나감
  const v = scoreVanna(BASE, { close: 690, vix_end: 14.8 });
  assert.equal(v.flow, 'dealer_sell');
  assert.equal(v.hit, false);
  assert.equal(scoreVanna(BASE, { close: 670, vix_end: 14.8 }).hit, true);
  assert.equal(scoreVanna(BASE, { close: 670 }).scorable, false);
});

test('트리거: 하나는 경계, 둘은 변경 후보, 같은 트리거 이틀 연속도 변경 후보', () => {
  const prev = { close: 675, g_flip: 671, vix_close: 15, gex_weighted: 100, put_oi_peak: 665 };
  const one = evaluateTriggers({ ...prev, close: 669 }, prev);
  assert.deepEqual(one.fired, ['g_cross']);
  assert.equal(one.status, 'alert');
  const two = evaluateTriggers({ ...prev, close: 669, vix_close: 17.6 }, prev);
  assert.equal(two.status, 'change_candidate');
  const again = evaluateTriggers({ ...prev, vix_close: 17.6 }, prev, DEFAULT_PARAMS, [['vix_move']]);
  assert.equal(again.status, 'change_candidate');
  assert.equal(evaluateTriggers({ ...prev }, prev).status, 'none');
});

test('통계: Wilson 구간과 부호 검정', () => {
  const w = wilson(6, 10);
  assert.ok(w.lo < 0.6 && w.hi > 0.6 && w.lo > 0.3 && w.hi < 0.85);
  assert.equal(wilson(0, 0).rate, null);
  assert.ok(Math.abs(signTest(5, 0) - 0.0625) < 1e-9);
  assert.equal(signTest(3, 3), 1);
});

test('bugFlags', () => {
  assert.deepEqual(bugFlags({ putwall_from_card: true, used_0dte_values: false }), ['putwall_from_card']);
  assert.deepEqual(bugFlags(undefined), []);
});

// ── 보정 ─────────────────────────────────────────

/** "진짜" 경계가 G 위 1.5%인 시장을 흉내: G에서 1.5% 이내면 그 주는 해제 범위로 움직였다 */
function syntheticWeeks(n, { seed = 1, flags } = {}) {
  let x = seed;
  const rnd = () => ((x = (x * 16807) % 2147483647) / 2147483647);
  const weeks = [];
  for (let i = 0; i < n; i++) {
    const dist = [0.9, 1.1, 1.2, 1.3, 1.4, 1.7, 2.0, 2.5][i % 8] + rnd() * 0.04;
    const spot = 680, g = spot / (1 + dist / 100);
    const inputs = { ...BASE, g_flip: g, flags };
    const sigma = spot * 15.2 / 100 / Math.sqrt(52);
    const ratio = dist < 1.5 ? 1.6 : 0.9;
    const d = new Date(Date.UTC(2026, 0, 5 + 7 * i)).toISOString().slice(0, 10);
    weeks.push({ week_start: d, inputs, outcome: { high: spot + ratio * sigma / 2, low: spot - ratio * sigma / 2, close: spot, vix_end: 15 } });
  }
  return weeks;
}

test('보정: 표본이 적으면 제안하지 않음', () => {
  const rep = calibrate({ weeks: syntheticWeeks(6) });
  assert.equal(rep.suggestions.length, 0);
  assert.equal(rep.params.find(p => p.key === 'g_distance_pct').status, 'insufficient_data');
});

test('보정: 경계가 실제로 위에 있으면 G 거리를 한 스텝(1.25)만 올리자고 제안', () => {
  const rep = calibrate({ weeks: syntheticWeeks(16), now: new Date('2026-12-14T00:00:00Z') });
  const s = rep.suggestions.find(x => x.key === 'g_distance_pct');
  assert.ok(s, JSON.stringify(rep.params.find(p => p.key === 'g_distance_pct'), null, 1));
  assert.equal(s.from, 1);
  assert.equal(s.to, 1.25);                    // 1.5가 정답이어도 한 번에 한 스텝
  assert.ok(['약함', '매우 약함', '보통'].includes(s.evidence));
  assert.equal(rep.sample.holdout_weeks, 6);   // 16의 1/3 올림
});

test('보정: 채점 기준은 잠김, 트리거는 진단만', () => {
  const rep = calibrate({ weeks: syntheticWeeks(16) });
  assert.equal(rep.params.find(p => p.key === 'compress_ratio_max').status, 'locked');
  assert.equal(rep.params.find(p => p.key === 'expand_ratio_min').status, 'locked');
  assert.equal(rep.params.find(p => p.key === 'trigger_vix_move_pct').status, 'diagnostic');
  assert.ok(!rep.suggestions.some(s => ['compress_ratio_max', 'expand_ratio_min', 'trigger_vix_move_pct'].includes(s.key)));
});

test('보정: 최근 4주 안에 바꾼 값은 냉각기간', () => {
  const rep = calibrate({ weeks: syntheticWeeks(16), now: new Date('2026-12-14T00:00:00Z'),
    history: [{ param_key: 'g_distance_pct', changed_at: '2026-12-01T00:00:00Z' }] });
  assert.equal(rep.params.find(p => p.key === 'g_distance_pct').status, 'cooldown');
});

test('보정: 버그 영향 입력은 제외되고 따로 셈', () => {
  const rep = calibrate({ weeks: syntheticWeeks(16, { flags: { putwall_from_card: true } }) });
  assert.equal(rep.sample.usable_weeks, 0);
  assert.equal(rep.sample.excluded_bug_weeks, 16);
  assert.equal(rep.suggestions.length, 0);
});

test('보정: 검증 구간에서 나빠지면 제안하지 않음', () => {
  // 앞 10주는 경계 1.5%, 뒤 6주는 경계가 1.0%로 돌아간 시장 → 학습에선 좋아 보여도 검증에서 손해
  const weeks = syntheticWeeks(16);
  for (const w of weeks.slice(10)) {
    const spot = 680, sigma = spot * 15.2 / 100 / Math.sqrt(52);
    const dist = (spot / w.inputs.g_flip - 1) * 100;
    const ratio = dist < 1.0 ? 1.6 : 0.9;
    w.outcome = { high: spot + ratio * sigma / 2, low: spot - ratio * sigma / 2, close: spot, vix_end: 15 };
  }
  const rep = calibrate({ weeks });
  assert.ok(!rep.suggestions.some(s => s.key === 'g_distance_pct' && s.to > 1));
});

test('보정: 무작위 결과에서는 거짓 제안이 드묾 (과적합 방지 확인)', () => {
  let x = 7;
  const rnd = () => ((x = (x * 48271) % 2147483647) / 2147483647);
  let withSuggestion = 0;
  const runs = 200;
  for (let r = 0; r < runs; r++) {
    const weeks = [];
    for (let i = 0; i < 15; i++) {
      const spot = 680;
      const inputs = {
        spot, g_flip: spot / (1 + (rnd() * 4 - 1) / 100), gex_weighted: rnd() < 0.8 ? 100 : -50, gex_weighted_prev: 100 + rnd() * 150,
        vix_closes: Array.from({ length: 11 }, () => 13 + rnd() * 8), days_to_opex: Math.floor(rnd() * 30),
        vanna_weighted: rnd() * 2000 - 1000, otm_put_iv: 0.15 + rnd() * 0.1, atm_iv: 0.15, recent_event_days_ago: Math.floor(rnd() * 10),
        spot_was_below_g: rnd() < 0.3,
      };
      const sigma = spot * 15 / 100 / Math.sqrt(52), ratio = 0.5 + rnd() * 2.5;
      weeks.push({ week_start: new Date(Date.UTC(2026, 0, 5 + 7 * i)).toISOString().slice(0, 10), inputs,
        outcome: { high: spot + ratio * sigma / 2, low: spot - ratio * sigma / 2, close: spot + (rnd() - 0.5) * 10, vix_end: 13 + rnd() * 8 } });
    }
    if (calibrate({ weeks }).suggestions.length) withSuggestion++;
  }
  const rate = withSuggestion / runs;
  console.log(`  무작위 데이터 15주에서 제안이 하나라도 나온 비율: ${(rate * 100).toFixed(1)}%`);
  assert.ok(rate < 0.10, `거짓 제안 비율 ${rate}`);
});

test('일일 요약: 미발동 제외, 버그 표본 분리, 확신도 비교는 20개 이상부터', () => {
  const rows = [
    { outcome: 'hit', confidence: 'high', regime: 'compression' },
    { outcome: 'partial', confidence: 'medium', regime: 'compression' },
    { outcome: 'miss', confidence: 'medium', regime: 'compression', bug_flags: ['used_0dte_values'] },
    { outcome: 'not_triggered', confidence: 'low', regime: 'compression' },
  ];
  const d = dailyBreakdown(rows);
  assert.equal(d.triggered, 3);
  assert.equal(d.not_triggered, 1);
  assert.equal(d.overall_clean.n, 2);
  assert.equal(d.overall_clean.rate, 0.75);
  assert.equal(d.excluded_bug_rows, 1);
  assert.match(d.confidence_check, /20개/);
});

test('보정: 관문 2개 통과 주에서 바나가 안 맞고 3개 이상에서만 맞으면 관문 수를 3으로 올리자고 제안', () => {
  const weeks = [];
  for (let i = 0; i < 18; i++) {
    const strong = i % 3 !== 0;                     // 3주 중 2주는 관문 3~4개, 1주는 2개
    const inputs = { ...BASE, vanna_weighted: 100000, days_to_opex: 10,
      recent_event_days_ago: strong ? 1 : 9, otm_put_iv: i % 2 ? 0.21 : 0.16 };
    // 바나 노출 양수 × VIX 하락 = 딜러 매도 → 가격 하락이면 적중
    const close = strong ? 670 : 690;
    weeks.push({ week_start: new Date(Date.UTC(2026, 0, 5 + 7 * i)).toISOString().slice(0, 10), inputs,
      outcome: { high: 690, low: 668, close, vix_end: 14.5 } });
  }
  const rep = calibrate({ weeks });
  const s = rep.suggestions.find(x => x.key === 'vanna_gates_required');
  assert.ok(s, JSON.stringify(rep.params.find(p => p.key === 'vanna_gates_required'), null, 1));
  assert.equal(s.from, 2);
  assert.equal(s.to, 3);
});
