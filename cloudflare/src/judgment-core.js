// ============================================
// judgment-core.js — 판단 틀 파라미터 · 국면 판정 · 채점 · 보정 (순수 함수)
// D1/네트워크에 의존하지 않으므로 Node 테스트에서 그대로 불러 씀.
// 출처: "DexBoard 판단 틀과 예측 채점표" (2026-12-14) — 모든 기준값은 잠정치.
//
// 원칙
//   1) 기준값은 이름 붙은 파라미터로만 존재하고, 바뀔 때마다 이력이 남는다.
//   2) 보정 화면은 제안만 한다. 적용은 원장님이 하나씩 승인한다.
//   3) 과적합 방지: 최소 표본, ±1 스텝만, 시간순 검증 구간, 최근 변경 냉각기간,
//      불확실성(Wilson 구간·부호 검정) 표시, 버그 영향 표본 제외.
//   4) 채점 기준(실현 비율 1.3·2.0)은 제안 대상이 아니다. 적중률을 올리려고
//      채점 기준을 옮기면 판단이 나아진 게 아니라 골대를 옮긴 것이기 때문.
// ============================================

// ── 역할
//   replay     : 기록된 입력값으로 다시 판정해 볼 수 있어 보정 제안 대상
//   diagnostic : 통계만 보여 주고 제안하지 않음
//   scoring    : 채점 기준. 제안 금지 (직접 바꾸는 것은 가능)
export const PARAM_SPECS = [
  // ── 1층 주간 국면
  { key: 'g_distance_pct', group: 'regime', role: 'replay', default: 1.0, min: 0.25, max: 3, step: 0.25, unit: '%',
    label: 'G 거리', desc: '현재가가 G(GEX Flip)보다 이 %보다 더 위에 있어야 압축. 이 % 이내면 해제로 봄.' },
  { key: 'vix_lookback_days', group: 'regime', role: 'replay', default: 5, min: 3, max: 10, step: 1, integer: true, unit: '거래일',
    label: 'VIX 방향 기간', desc: 'VIX 방향(하락·횡보·상승)을 이 거래일 수의 변화로 판단.' },
  { key: 'vix_flat_pct', group: 'regime', role: 'replay', default: 3, min: 0, max: 10, step: 1, unit: '%',
    label: 'VIX 횡보 폭', desc: 'VIX 방향 기간 동안 변화가 ±이 % 이내면 횡보. 문서의 "하락 또는 횡보"를 숫자로 정한 값(새로 정한 잠정치).' },
  { key: 'support_window_days', group: 'regime', role: 'replay', default: 14, min: 7, max: 21, step: 1, integer: true, unit: '일',
    label: '지지창 길이', desc: '월간 만기까지 남은 날(달력일)이 이 값 이하면 지지창. 밖이면 약세창(해제).' },
  { key: 'gex_drop_pct', group: 'regime', role: 'replay', default: 40, min: 20, max: 70, step: 5, unit: '%',
    label: 'GEX 급감 기준', desc: '가중 GEX가 전주보다 이 % 넘게 줄면 해제. 문서의 "크게 줄면"을 숫자로 정한 값(새로 정한 잠정치).' },
  { key: 'reversion_vix_drop_pct', group: 'regime', role: 'replay', default: 10, min: 5, max: 25, step: 1, unit: '%',
    label: 'VIX 고점 대비 하락', desc: '최근 고점보다 VIX가 이 % 넘게 내렸으면 "IV 빠른 하락"으로 봄 (되돌림 판정).' },
  { key: 'event_window_days', group: 'regime', role: 'replay', default: 2, min: 1, max: 5, step: 1, integer: true, unit: '일',
    label: '이벤트 직후·직전 범위', desc: 'FOMC·CPI가 이 일수 안에 있었거나 있을 때 "이벤트 직후/직전". 되돌림과 바나 관문 1에 씀.' },

  // ── 국면 변경 트리거 (진단만)
  { key: 'trigger_vix_move_pct', group: 'trigger', role: 'diagnostic', default: 15, min: 8, max: 30, step: 1, unit: '%',
    label: 'VIX 하루 변동 트리거', desc: 'VIX 종가가 전일 대비 이 % 넘게 움직이면 트리거.' },
  { key: 'triggers_required', group: 'trigger', role: 'diagnostic', default: 2, min: 1, max: 4, step: 1, integer: true, unit: '개',
    label: '동시 트리거 수', desc: '하루에 이 수 이상 트리거가 걸리면 국면 변경 후보.' },
  { key: 'trigger_confirm_days', group: 'trigger', role: 'diagnostic', default: 2, min: 1, max: 3, step: 1, integer: true, unit: '일',
    label: '트리거 연속 확인', desc: '같은 트리거가 이 일수 연속으로 걸리면 국면 변경 후보. 하루만이면 경계.' },

  // ── 바나 관문
  { key: 'vanna_gates_required', group: 'vanna', role: 'replay', default: 2, min: 1, max: 4, step: 1, integer: true, unit: '개',
    label: '바나 관문 통과 수', desc: '네 관문 중 이 수 이상 통과한 주에만 바나를 판단 근거로 씀.' },
  { key: 'vanna_flow_ratio', group: 'vanna', role: 'replay', default: 0.5, min: 0.2, max: 1.5, step: 0.05, unit: '배',
    label: '바나/감마 흐름 비', desc: '관문 2: 바나 흐름이 감마 흐름의 이 배 이상이면 통과.' },
  { key: 'vix_elevated_level', group: 'vanna', role: 'replay', default: 20, min: 14, max: 30, step: 1, unit: 'pt',
    label: 'VIX 높음 기준', desc: '관문 1: VIX가 이 값 이상이면서 꺾이는 중이면 "IV가 움직일 이유"로 봄.' },
  { key: 'put_iv_premium_min', group: 'vanna', role: 'replay', default: 0.04, min: 0.01, max: 0.10, step: 0.005, unit: 'IV',
    label: '풋 IV 웃돈', desc: '관문 4: OTM 풋 IV − ATM IV가 이 값(소수, 0.04 = 4포인트) 이상이면 "줄어들 IV가 쌓여 있음".' },
  { key: 'vanna_dte_min', group: 'vanna', role: 'replay', default: 2, min: 0, max: 7, step: 1, integer: true, unit: '일',
    label: '바나 최소 잔존일', desc: '관문 3: 월간 만기까지 이 일수 이상 남아야 통과.' },
  { key: 'vanna_dte_max', group: 'vanna', role: 'replay', default: 21, min: 10, max: 35, step: 1, integer: true, unit: '일',
    label: '바나 최대 잔존일', desc: '관문 3: 월간 만기까지 이 일수 이하여야 통과 (만기 전 1~3주에 바나가 큼).' },
  { key: 'default_iv_move', group: 'vanna', role: 'diagnostic', default: 0.02, min: 0.005, max: 0.05, step: 0.005, unit: 'IV',
    label: '기본 예상 IV 변화', desc: '관문 2 계산에서 주간 입력에 예상 IV 변화가 없을 때 쓰는 크기 (0.02 = VIX 2포인트).' },

  // ── 채점 기준 (제안 금지)
  { key: 'compress_ratio_max', group: 'scoring', role: 'scoring', default: 1.3, min: 0.9, max: 1.6, step: 0.05, unit: '배',
    label: '압축 적중 상한', desc: '주간 실현 비율이 이 값 미만이면 압축 적중. 채점 기준이라 보정 제안 대상이 아님.' },
  { key: 'expand_ratio_min', group: 'scoring', role: 'scoring', default: 2.0, min: 1.6, max: 3.0, step: 0.05, unit: '배',
    label: '확대 적중 하한', desc: '주간 실현 비율이 이 값 초과면 확대 적중. 채점 기준이라 보정 제안 대상이 아님.' },
];

export const SPEC_BY_KEY = Object.fromEntries(PARAM_SPECS.map(s => [s.key, s]));
export const DEFAULT_PARAMS = Object.fromEntries(PARAM_SPECS.map(s => [s.key, s.default]));

export const REGIMES = ['compression', 'release', 'expansion', 'reversion'];
export const REGIME_LABEL = { compression: '압축', release: '해제', expansion: '확대', reversion: '되돌림' };
export const OUTCOMES = ['hit', 'partial', 'miss', 'not_triggered'];
export const CONFIDENCES = ['low', 'medium', 'high'];

// 보정 규칙 — 코드 상수 (화면에서는 읽기 전용으로 보여 줌)
export const CALIBRATION_RULES = {
  min_train_weeks: 8,        // 문서: "8주 채점 뒤 조정"
  min_holdout_weeks: 4,      // 시간순 마지막 구간
  holdout_fraction: 1 / 3,
  min_train_net: 2,          // 학습 구간에서 후보가 이긴 주 − 진 주
  max_sign_p: 0.25,          // 전체 기간 부호 검정 p값 상한 (우연일 가능성이 너무 크면 제안 안 함)
  cooldown_days: 28,         // 최근 4주 안에 바꾼 파라미터는 제안하지 않음
  vanna_min_open_train: 6,   // 바나 관문이 열린 주 최소 수
  vanna_min_open_holdout: 3,
  vanna_min_precision_gain: 0.10,
  daily_min_samples: 20,     // 문서: "최소 20거래일"
  ci_z: 1.645,               // 90% 구간
};

const round = (x, d = 4) => (x == null || !Number.isFinite(x) ? x : Math.round(x * 10 ** d) / 10 ** d);
const num = x => (x === null || x === undefined || x === '' ? null : (Number.isFinite(+x) ? +x : null));

// ─────────────────────────────────────────────
// 파라미터
// ─────────────────────────────────────────────

/** 저장된 값(일부)을 기본값 위에 덮어씀. 알 수 없는 키는 버림. */
export function mergeParams(stored = {}) {
  const out = { ...DEFAULT_PARAMS };
  for (const [k, v] of Object.entries(stored || {})) {
    if (SPEC_BY_KEY[k] && Number.isFinite(+v)) out[k] = +v;
  }
  return out;
}

/** 값 하나를 검사. 다른 파라미터와의 관계(압축 상한 < 확대 하한 등)도 확인. */
export function validateParam(key, value, params = DEFAULT_PARAMS) {
  const spec = SPEC_BY_KEY[key];
  if (!spec) return { ok: false, error: `알 수 없는 파라미터: ${key}` };
  const v = num(value);
  if (v === null) return { ok: false, error: '숫자가 아닙니다' };
  if (v < spec.min || v > spec.max) return { ok: false, error: `${spec.label}은(는) ${spec.min}~${spec.max} 사이여야 합니다` };
  if (spec.integer && !Number.isInteger(v)) return { ok: false, error: `${spec.label}은(는) 정수여야 합니다` };
  const next = { ...params, [key]: v };
  if (next.compress_ratio_max >= next.expand_ratio_min) return { ok: false, error: '압축 적중 상한은 확대 적중 하한보다 작아야 합니다' };
  if (next.vanna_dte_min >= next.vanna_dte_max) return { ok: false, error: '바나 최소 잔존일은 최대 잔존일보다 작아야 합니다' };
  return { ok: true, value: v };
}

/** ±1 스텝 후보. 범위·관계 검사를 통과한 것만. */
export function neighborValues(key, params) {
  const spec = SPEC_BY_KEY[key];
  const cur = params[key];
  const out = [];
  for (const dir of [-1, 1]) {
    const cand = round(cur + dir * spec.step, 6);
    if (validateParam(key, cand, params).ok) out.push(cand);
  }
  return out;
}

// ─────────────────────────────────────────────
// 1층: 주간 국면 판정
// ─────────────────────────────────────────────

/**
 * 주간 입력 (월요일 장 전에 읽는 값)
 *   spot, g_flip, gex_weighted, gex_weighted_prev?,
 *   vix_closes: [오래된 것 → 최근 종가] (방향 기간 + 1개 이상),
 *   days_to_opex (다음 월간 만기까지 달력일),
 *   spot_was_below_g? (최근 G 아래에 있었는지: 되돌림의 "G 재탈환"),
 *   recent_event_days_ago? (마지막 FOMC·CPI가 며칠 전), next_event_days? (다음 이벤트까지 며칠),
 *   put_iv_change? (풋 IV 변화, 소수), call_wall?, put_oi_peak?,
 *   vanna_weighted?, expected_iv_change? (부호 있는 소수), otm_put_iv?, atm_iv?,
 *   flags?: { putwall_from_card, used_0dte_values }  ← 버그 영향 입력 표시
 */
export function vixStats(closes, lookback) {
  const c = (closes || []).map(num).filter(x => x !== null && x > 0);
  const last = c.length ? c[c.length - 1] : null;
  const out = { last, change_pct: null, day_move_pct: null, peak: null, drop_from_peak_pct: null };
  if (c.length >= 2) out.day_move_pct = (c[c.length - 1] / c[c.length - 2] - 1) * 100;
  if (c.length >= lookback + 1) {
    const base = c[c.length - 1 - lookback];
    out.change_pct = (last / base - 1) * 100;
    const win = c.slice(c.length - 1 - lookback);
    out.peak = Math.max(...win);
    out.drop_from_peak_pct = (1 - last / out.peak) * 100;
  }
  return out;
}

export function classifyRegime(inputs, params = DEFAULT_PARAMS) {
  const p = mergeParams(params);
  const spot = num(inputs.spot), g = num(inputs.g_flip), gex = num(inputs.gex_weighted);
  const gexPrev = num(inputs.gex_weighted_prev);
  const dte = num(inputs.days_to_opex);
  const vix = vixStats(inputs.vix_closes, p.vix_lookback_days);
  const reasons = [];

  if (spot === null || g === null || gex === null || g <= 0) {
    return { regime: 'release', reasons: ['현재가·G·가중 GEX 중 빠진 값이 있어 판정 불가 → 해제로 둠'], checks: { incomplete: true }, vix };
  }
  const gDist = (spot - g) / g * 100;
  const vixDir = vix.change_pct === null ? null
    : vix.change_pct > p.vix_flat_pct ? 'up'
    : vix.change_pct < -p.vix_flat_pct ? 'down' : 'flat';
  const gexDropPct = gexPrev !== null && gexPrev > 0 ? (1 - gex / gexPrev) * 100 : null;
  const gexDropped = gexDropPct !== null && gexDropPct > p.gex_drop_pct;
  const ago = num(inputs.recent_event_days_ago);
  const eventRecent = ago !== null && ago >= 0 && ago <= p.event_window_days;
  const ivFastDrop = vix.drop_from_peak_pct !== null && vix.drop_from_peak_pct > p.reversion_vix_drop_pct;
  const putIvChange = num(inputs.put_iv_change);
  const inSupport = dte !== null && dte <= p.support_window_days;

  const checks = {
    g_distance_pct: round(gDist, 3), vix_dir: vixDir, vix_change_pct: round(vix.change_pct, 2),
    vix_drop_from_peak_pct: round(vix.drop_from_peak_pct, 2), gex_drop_pct: round(gexDropPct, 2),
    gex_dropped: gexDropped, event_recent: eventRecent, iv_fast_drop: ivFastDrop, in_support_window: inSupport,
  };

  // 되돌림: (이벤트 직후 또는 VIX 고점 대비 빠른 하락) + VIX 하락 + G 재탈환
  if ((eventRecent || ivFastDrop) && vixDir === 'down' && spot > g && inputs.spot_was_below_g === true) {
    reasons.push(eventRecent ? '이벤트 직후' : `VIX 고점 대비 ${round(vix.drop_from_peak_pct, 1)}% 하락`,
      'VIX 하락', '현재가가 G를 재탈환');
    return { regime: 'reversion', reasons, checks, vix };
  }
  // 확대: G 아래 + 가중 GEX 음수 + VIX 상승 (+ 풋 IV 상승, 값이 있을 때)
  if (spot < g && gex < 0 && vixDir === 'up' && (putIvChange === null || putIvChange > 0)) {
    reasons.push('현재가가 G 아래', '가중 GEX 음수', 'VIX 상승');
    if (putIvChange !== null) reasons.push('풋 IV 상승');
    return { regime: 'expansion', reasons, checks, vix };
  }
  // 압축: G보다 충분히 위 + GEX 양수 + VIX 하락·횡보 + 지지창 + GEX 급감 아님
  if (gDist > p.g_distance_pct && gex > 0 && (vixDir === 'down' || vixDir === 'flat') && inSupport && !gexDropped) {
    reasons.push(`현재가가 G보다 ${round(gDist, 2)}% 위`, '가중 GEX 양수', `VIX ${vixDir === 'down' ? '하락' : '횡보'}`, '지지창 안');
    return { regime: 'compression', reasons, checks, vix };
  }
  // 해제: 나머지 — 왜 압축이 아닌지 적어 둠
  if (!inSupport) reasons.push(dte === null ? '만기까지 날짜 없음' : '지지창 밖(약세창)');
  if (gexDropped) reasons.push(`가중 GEX 전주 대비 ${round(gexDropPct, 1)}% 감소`);
  if (Math.abs(gDist) <= p.g_distance_pct) reasons.push(`현재가가 G에서 ${round(Math.abs(gDist), 2)}% 이내`);
  if (vixDir === null) reasons.push('VIX 방향 판단에 필요한 종가 부족');
  if (gex > 0 && spot < g) reasons.push('혼합 신호: GEX 양수인데 G 아래');
  if (gex < 0 && spot > g) reasons.push('혼합 신호: GEX 음수인데 G 위');
  if (gDist > p.g_distance_pct && gex > 0 && vixDir === 'up') reasons.push('VIX 상승 중이라 압축 아님');
  if (!reasons.length) reasons.push('어느 국면 조건도 다 맞지 않음');
  return { regime: 'release', reasons, checks, vix };
}

// ─────────────────────────────────────────────
// 바나 관문
// ─────────────────────────────────────────────

/**
 * 바나 흐름 = 딜러 바나 노출(저장값) × IV 변화. 곱이 양수면 딜러 매수, 음수면 매도.
 * 관문 4개 중 vanna_gates_required 이상 통과한 주에만 바나를 씀.
 */
export function vannaGate(inputs, params = DEFAULT_PARAMS) {
  const p = mergeParams(params);
  const vix = vixStats(inputs.vix_closes, p.vix_lookback_days);
  const spot = num(inputs.spot), gex = num(inputs.gex_weighted), vanna = num(inputs.vanna_weighted);
  const dte = num(inputs.days_to_opex);
  const ivExp = num(inputs.expected_iv_change);
  const ivMove = ivExp !== null ? Math.abs(ivExp) : p.default_iv_move;
  const ago = num(inputs.recent_event_days_ago), next = num(inputs.next_event_days);

  // 관문 1: IV가 움직일 이유
  const reasons1 = [];
  if (ago !== null && ago >= 0 && ago <= p.event_window_days) reasons1.push('이벤트 직후');
  if (next !== null && next >= 0 && next <= p.event_window_days) reasons1.push('이벤트 직전');
  if (vix.last !== null && vix.last >= p.vix_elevated_level && vix.change_pct !== null && vix.change_pct < 0) reasons1.push('높은 VIX가 꺾이는 중');
  if (vix.last !== null && vix.last < p.vix_elevated_level && vix.day_move_pct !== null && vix.day_move_pct >= p.trigger_vix_move_pct) reasons1.push('낮은 IV에서 충격');
  const g1 = { pass: reasons1.length > 0, detail: reasons1.join(', ') || '해당 없음' };

  // 관문 2: 바나 흐름 ≥ 비율 × 감마 흐름
  let g2;
  if (spot === null || gex === null || vanna === null || vix.last === null) {
    g2 = { pass: false, missing: true, detail: '가중 바나·GEX·VIX 중 빠진 값' };
  } else {
    const vannaFlow = Math.abs(vanna * ivMove);
    const gammaFlow = Math.abs(gex * spot * vix.last / 100 / Math.sqrt(252));
    const ratio = gammaFlow > 0 ? vannaFlow / gammaFlow : Infinity;
    g2 = { pass: ratio >= p.vanna_flow_ratio, ratio: round(ratio, 3), vanna_flow: round(vannaFlow, 4), gamma_flow: round(gammaFlow, 4),
      detail: `바나/감마 = ${round(ratio, 2)} (기준 ${p.vanna_flow_ratio})` };
  }
  // 관문 3: 만기까지 시간
  const g3 = dte === null ? { pass: false, missing: true, detail: '만기까지 날짜 없음' }
    : { pass: dte >= p.vanna_dte_min && dte <= p.vanna_dte_max, detail: `만기까지 ${dte}일 (기준 ${p.vanna_dte_min}~${p.vanna_dte_max})` };
  // 관문 4: 줄어들 IV
  const otm = num(inputs.otm_put_iv), atm = num(inputs.atm_iv);
  const g4 = otm === null || atm === null ? { pass: false, missing: true, detail: 'OTM 풋 IV·ATM IV 없음' }
    : { pass: otm - atm >= p.put_iv_premium_min, premium: round(otm - atm, 4), detail: `풋 IV 웃돈 ${round(otm - atm, 3)} (기준 ${p.put_iv_premium_min})` };

  const gates = { iv_reason: g1, flow_size: g2, time_left: g3, put_iv: g4 };
  const passed = Object.values(gates).filter(x => x.pass).length;
  const use = passed >= p.vanna_gates_required;
  let expected_flow = null;
  if (vanna !== null && ivExp !== null && ivExp !== 0 && vanna !== 0) expected_flow = vanna * ivExp > 0 ? 'dealer_buy' : 'dealer_sell';
  return { use, passed, required: p.vanna_gates_required, gates, expected_flow };
}

// ─────────────────────────────────────────────
// 트리거 (일별 판독값)
// ─────────────────────────────────────────────

/**
 * day: { close, g_flip, vix_close, gex_weighted, put_oi_peak }
 * prev: 전 거래일 같은 형식. recentFired: 직전 거래일들의 트리거 목록 배열 (최근이 마지막).
 */
export function evaluateTriggers(day, prev, params = DEFAULT_PARAMS, recentFired = []) {
  const p = mergeParams(params);
  const fired = [];
  if (!day || !prev) return { fired, status: 'none' };
  const side = (x, lvl) => (num(x) === null || num(lvl) === null ? null : Math.sign(num(x) - num(lvl)));
  const s1 = side(day.close, day.g_flip), s0 = side(prev.close, prev.g_flip);
  if (s1 !== null && s0 !== null && s1 !== 0 && s0 !== 0 && s1 !== s0) fired.push('g_cross');
  const v1 = num(day.vix_close), v0 = num(prev.vix_close);
  if (v1 !== null && v0 !== null && v0 > 0 && Math.abs(v1 / v0 - 1) * 100 > p.trigger_vix_move_pct) fired.push('vix_move');
  const x1 = num(day.gex_weighted), x0 = num(prev.gex_weighted);
  if (x1 !== null && x0 !== null && x1 !== 0 && x0 !== 0 && Math.sign(x1) !== Math.sign(x0)) fired.push('gex_sign');
  const q1 = side(day.close, day.put_oi_peak), q0 = side(prev.close, prev.put_oi_peak);
  if (q1 !== null && q0 !== null && q1 !== 0 && q0 !== 0 && q1 !== q0) fired.push('put_peak_cross');

  let status = fired.length ? 'alert' : 'none';
  if (fired.length >= p.triggers_required) status = 'change_candidate';
  const need = p.trigger_confirm_days - 1;
  if (status !== 'change_candidate' && need >= 1 && recentFired.length >= need) {
    const tail = recentFired.slice(-need);
    if (fired.some(t => tail.every(list => (list || []).includes(t)))) status = 'change_candidate';
  }
  if (status !== 'change_candidate' && need === 0 && fired.length) status = 'change_candidate';
  return { fired, status };
}

export const TRIGGER_LABEL = {
  g_cross: '종가가 G를 넘어섬', vix_move: 'VIX 급변', gex_sign: '가중 GEX 부호 전환', put_peak_cross: '풋 OI 피크 이탈·재탈환',
};

// ─────────────────────────────────────────────
// 채점
// ─────────────────────────────────────────────

export const OUTCOME_POINTS = { hit: 1, partial: 0.5, miss: 0, not_triggered: null };

/** 주간 결과 outcome: { high, low, close, vix_end } — 시가 기준은 입력의 spot, VIX 기준은 입력 VIX 마지막 종가 */
export function scoreWeek(inputs, outcome, regime, params = DEFAULT_PARAMS) {
  const p = mergeParams(params);
  const spot = num(inputs.spot);
  const vixStart = vixStats(inputs.vix_closes, 1).last;
  const hi = num(outcome?.high), lo = num(outcome?.low), cl = num(outcome?.close), vixEnd = num(outcome?.vix_end);
  if (spot === null || vixStart === null || hi === null || lo === null) return { scorable: false };
  const sigma = spot * vixStart / 100 / Math.sqrt(52);
  const ratio = (hi - lo) / sigma;
  let hit;
  if (regime === 'compression') hit = ratio < p.compress_ratio_max;
  else if (regime === 'expansion') hit = ratio > p.expand_ratio_min;
  else if (regime === 'release') hit = ratio >= p.compress_ratio_max && ratio <= p.expand_ratio_min;
  else if (regime === 'reversion') hit = cl !== null && vixEnd !== null ? cl > spot && vixEnd < vixStart : null;
  else hit = null;
  return { scorable: hit !== null, implied_sigma: round(sigma, 3), realized_ratio: round(ratio, 3), hit };
}

/**
 * 바나 방향 채점: 실제 IV 변화를 넣었을 때 딜러 흐름 방향(노출 × ΔIV)과 그 주 가격 방향이 같았는지.
 * IV 예측이 맞았는지가 아니라 "바나가 가격을 움직였는지"만 봄 → 관문 보정용.
 */
export function scoreVanna(inputs, outcome) {
  const vanna = num(inputs.vanna_weighted), spot = num(inputs.spot);
  const vixStart = vixStats(inputs.vix_closes, 1).last;
  const cl = num(outcome?.close), vixEnd = num(outcome?.vix_end);
  if ([vanna, spot, vixStart, cl, vixEnd].some(x => x === null)) return { scorable: false };
  const ivChange = (vixEnd - vixStart) / 100;
  const flow = Math.sign(vanna * ivChange), price = Math.sign(cl - spot);
  if (flow === 0 || price === 0) return { scorable: false };
  return { scorable: true, flow: flow > 0 ? 'dealer_buy' : 'dealer_sell', hit: flow === price };
}

/** 입력이 버그 영향 값을 썼는지 (풋 델타 버그: Put Wall 카드·Flip Zone 카드 / 0DTE 시간 버그: 오전 Live 탭) */
export function bugFlags(flags = {}) {
  const out = [];
  if (flags?.putwall_from_card) out.push('putwall_from_card');
  if (flags?.flipzone_from_card) out.push('flipzone_from_card');
  if (flags?.used_0dte_values) out.push('used_0dte_values');
  return out;
}
export const BUG_FLAG_LABEL = {
  putwall_from_card: 'Put Wall 카드 값 사용 (풋 델타 버그로 실제보다 아래에 찍힐 수 있음)',
  flipzone_from_card: 'Flip Zone 카드 값 사용 (DEX 기준이라 풋 델타 버그 영향)',
  used_0dte_values: 'Live 탭 0DTE 값 사용 (오전엔 0DTE 시간 버그로 감마·참 과장)',
};

// ─────────────────────────────────────────────
// 통계
// ─────────────────────────────────────────────

/** Wilson 구간. k는 점수 합(부분 적중 0.5 포함 가능) → 근사 */
export function wilson(k, n, z = CALIBRATION_RULES.ci_z) {
  if (!n) return { rate: null, lo: null, hi: null, n: 0 };
  const ph = k / n, z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (ph + z2 / (2 * n)) / denom;
  const half = z * Math.sqrt(ph * (1 - ph) / n + z2 / (4 * n * n)) / denom;
  return { rate: round(ph, 4), lo: round(Math.max(0, center - half), 4), hi: round(Math.min(1, center + half), 4), n, k };
}

/** 부호 검정 (짝지은 승·패, 양측) */
export function signTest(wins, losses) {
  const n = wins + losses;
  if (!n) return 1;
  const k = Math.min(wins, losses);
  let tail = 0;
  for (let i = 0; i <= k; i++) tail += binom(n, i);
  return Math.min(1, 2 * tail / 2 ** n);
}
function binom(n, k) {
  let r = 1;
  for (let i = 1; i <= k; i++) r = r * (n - k + i) / i;
  return r;
}

function evidenceLabel(p) {
  if (p < 0.05) return '보통';
  if (p < 0.2) return '약함';
  return '매우 약함';
}

// ─────────────────────────────────────────────
// 보정 (제안만 함)
// ─────────────────────────────────────────────

/**
 * weeks: [{ week_start, inputs, outcome, regime_final?, params_snapshot? }]
 * history: [{ param_key, changed_at }]
 * days: [{ date, status, scenarios:[{outcome, confidence, regime, vanna_used, bug_flags, params_snapshot}] }] (진단용)
 */
export function calibrate({ weeks = [], params = DEFAULT_PARAMS, history = [], daily = [], days = [], now = new Date() } = {}) {
  const P = mergeParams(params);
  const R = CALIBRATION_RULES;

  const scored = weeks
    .filter(w => w && w.inputs && w.outcome)
    .sort((a, b) => String(a.week_start).localeCompare(String(b.week_start)));
  const excluded = scored.filter(w => bugFlags(w.inputs.flags).length > 0);
  const usable = scored.filter(w => bugFlags(w.inputs.flags).length === 0);

  const nHold = usable.length ? Math.max(R.min_holdout_weeks, Math.ceil(usable.length * R.holdout_fraction)) : 0;
  const split = Math.max(0, usable.length - nHold);
  const train = usable.slice(0, split), hold = usable.slice(split);

  const regimeHits = (ws, prm) => ws.map(w => {
    const r = classifyRegime(w.inputs, prm).regime;
    return scoreWeek(w.inputs, w.outcome, r, P).hit; // 채점 기준은 항상 현재 값으로 고정
  });
  const vannaRows = (ws, prm) => ws.map(w => {
    const g = vannaGate(w.inputs, prm);
    const s = scoreVanna(w.inputs, w.outcome);
    return { open: g.use, scorable: s.scorable, hit: s.hit };
  });

  const lastChange = {};
  for (const h of history) {
    const t = Date.parse(h.changed_at);
    if (Number.isFinite(t) && (!lastChange[h.param_key] || t > lastChange[h.param_key])) lastChange[h.param_key] = t;
  }

  const results = [];
  for (const spec of PARAM_SPECS) {
    const cur = P[spec.key];
    const base = { key: spec.key, label: spec.label, group: spec.group, role: spec.role, current: cur, step: spec.step, unit: spec.unit };
    base.in_force = inForceBreakdown(spec.key, scored, daily, P);

    if (spec.role === 'scoring') {
      results.push({ ...base, status: 'locked', note: '채점 기준이라 제안하지 않음. 실현 비율 분포만 참고하세요.' });
      continue;
    }
    if (spec.role === 'diagnostic') {
      results.push({ ...base, status: 'diagnostic', note: spec.group === 'trigger' ? '트리거 통계만 보여 줌' : '가정값이라 제안하지 않음' });
      continue;
    }
    const lc = lastChange[spec.key];
    const cooling = lc && (now.getTime() - lc) < R.cooldown_days * 86400000;

    if (spec.group === 'vanna') {
      results.push({ ...base, ...calibrateVannaParam(spec, P, train, hold, vannaRows, cooling) });
    } else {
      results.push({ ...base, ...calibrateRegimeParam(spec, P, train, hold, regimeHits, cooling) });
    }
  }

  const ratios = usable.map(w => scoreWeek(w.inputs, w.outcome, 'release', P).realized_ratio).filter(x => x != null);
  return {
    generated_at: now.toISOString(),
    rules: R,
    sample: { scored_weeks: scored.length, usable_weeks: usable.length, excluded_bug_weeks: excluded.length, train_weeks: train.length, holdout_weeks: hold.length },
    current_rule_hit_rate: hitSummary(regimeHits(usable, P)),
    realized_ratio: { n: ratios.length, values: ratios, median: median(ratios) },
    params: results,
    suggestions: results.filter(r => r.status === 'suggest').map(r => r.suggestion),
    daily: dailyBreakdown(daily),
    triggers: triggerDiagnostics(days, daily),
  };
}

function hitSummary(hits) {
  const valid = hits.filter(h => h !== null && h !== undefined);
  return wilson(valid.filter(Boolean).length, valid.length);
}

function calibrateRegimeParam(spec, P, train, hold, regimeHits, cooling) {
  const R = CALIBRATION_RULES;
  const curTrain = regimeHits(train, P), curHold = regimeHits(hold, P);
  const out = { current_train: hitSummary(curTrain), current_holdout: hitSummary(curHold), candidates: [] };
  for (const v of neighborValues(spec.key, P)) {
    const prm = { ...P, [spec.key]: v };
    const cTrain = regimeHits(train, prm), cHold = regimeHits(hold, prm);
    const pair = (a, b) => {
      let w = 0, l = 0;
      a.forEach((x, i) => { const y = b[i]; if (x == null || y == null) return; if (y && !x) w++; if (x && !y) l++; });
      return { wins: w, losses: l, net: w - l };
    };
    const tr = pair(curTrain, cTrain), ho = pair(curHold, cHold);
    const all = { wins: tr.wins + ho.wins, losses: tr.losses + ho.losses };
    const p = signTest(all.wins, all.losses);
    out.candidates.push({ value: v, train: hitSummary(cTrain), holdout: hitSummary(cHold), train_pair: tr, holdout_pair: ho,
      p_value: round(p, 4), evidence: evidenceLabel(p) });
  }
  if (train.length < R.min_train_weeks || hold.length < R.min_holdout_weeks) {
    return { ...out, status: 'insufficient_data', note: `채점된 주가 부족 (학습 ${train.length}/${R.min_train_weeks}, 검증 ${hold.length}/${R.min_holdout_weeks})` };
  }
  if (cooling) return { ...out, status: 'cooldown', note: `최근 ${R.cooldown_days}일 안에 바꾼 값이라 제안하지 않음` };
  const ok = out.candidates
    .filter(c => c.train_pair.net >= R.min_train_net && c.holdout_pair.net >= 0 && c.p_value <= R.max_sign_p)
    .sort((a, b) => (b.train_pair.net + b.holdout_pair.net) - (a.train_pair.net + a.holdout_pair.net) || a.p_value - b.p_value);
  if (!ok.length) return { ...out, status: 'no_improvement', note: '±1 스텝 후보가 학습·검증 구간 모두에서 낫지 않음' };
  const best = ok[0];
  return { ...out, status: 'suggest', suggestion: {
    key: spec.key, label: spec.label, from: P[spec.key], to: best.value, unit: spec.unit, evidence: best.evidence, p_value: best.p_value,
    summary: `학습 구간 ${best.train_pair.wins}주 개선·${best.train_pair.losses}주 악화, 검증 구간 ${best.holdout_pair.wins}주 개선·${best.holdout_pair.losses}주 악화`,
    current_rate: out.current_train, candidate_rate: best.train,
  } };
}

function calibrateVannaParam(spec, P, train, hold, vannaRows, cooling) {
  const R = CALIBRATION_RULES;
  const prec = rows => {
    const open = rows.filter(r => r.open && r.scorable);
    return { ...wilson(open.filter(r => r.hit).length, open.length), open: open.length };
  };
  const out = { current_train: prec(vannaRows(train, P)), current_holdout: prec(vannaRows(hold, P)), candidates: [] };
  for (const v of neighborValues(spec.key, P)) {
    const prm = { ...P, [spec.key]: v };
    out.candidates.push({ value: v, train: prec(vannaRows(train, prm)), holdout: prec(vannaRows(hold, prm)) });
  }
  if (train.length < R.min_train_weeks || hold.length < R.min_holdout_weeks) {
    return { ...out, status: 'insufficient_data', note: `채점된 주가 부족 (학습 ${train.length}/${R.min_train_weeks}, 검증 ${hold.length}/${R.min_holdout_weeks})` };
  }
  if (cooling) return { ...out, status: 'cooldown', note: `최근 ${R.cooldown_days}일 안에 바꾼 값이라 제안하지 않음` };
  const ok = out.candidates.filter(c =>
    c.train.open >= R.vanna_min_open_train && c.holdout.open >= R.vanna_min_open_holdout &&
    out.current_train.rate !== null && c.train.rate - out.current_train.rate >= R.vanna_min_precision_gain &&
    c.train.lo > 0.5 &&                       // 동전 던지기(50%)보다 낫다는 게 구간 하한으로도 보여야 함
    c.holdout.rate >= 0.5 &&
    (out.current_holdout.rate === null || c.holdout.rate >= out.current_holdout.rate))
    .sort((a, b) => b.train.rate - a.train.rate);
  if (!ok.length) return { ...out, status: 'no_improvement', note: '관문이 열린 주의 바나 방향 적중률이 뚜렷하게 나아지는 후보 없음' };
  const best = ok[0];
  const widthNote = best.train.hi - best.train.lo > 0.4 ? ' 구간이 넓어 확신할 수 없음' : '';
  return { ...out, status: 'suggest', suggestion: {
    key: spec.key, label: spec.label, from: P[spec.key], to: best.value, unit: spec.unit,
    evidence: best.train.lo > 0.6 ? '보통' : '약함', p_value: null,
    summary: `관문 열린 주 적중률 학습 ${pct(out.current_train.rate)} → ${pct(best.train.rate)}, 검증 ${pct(out.current_holdout.rate)} → ${pct(best.holdout.rate)}.${widthNote}`,
    current_rate: out.current_train, candidate_rate: best.train,
  } };
}

const pct = x => (x == null ? '–' : `${Math.round(x * 100)}%`);

/** 실제로 그 값이 걸려 있던 기간의 적중률 (스냅샷 기준) */
function inForceBreakdown(key, scoredWeeks, daily, P) {
  const byVal = {};
  const bucket = v => (byVal[v] ??= { value: v, weekly_hits: 0, weekly_n: 0, daily_points: 0, daily_n: 0 });
  for (const w of scoredWeeks) {
    const v = w.params_snapshot?.[key];
    if (v === undefined) continue;
    const s = scoreWeek(w.inputs, w.outcome, w.regime_final ?? classifyRegime(w.inputs, w.params_snapshot).regime, P);
    if (!s.scorable) continue;
    const b = bucket(v); b.weekly_n++; if (s.hit) b.weekly_hits++;
  }
  for (const d of daily) {
    const v = d.params_snapshot?.[key];
    const pts = OUTCOME_POINTS[d.outcome];
    if (v === undefined || pts === null || pts === undefined) continue;
    const b = bucket(v); b.daily_n++; b.daily_points += pts;
  }
  return Object.values(byVal).sort((a, b) => a.value - b.value).map(b => ({
    value: b.value, weekly: wilson(b.weekly_hits, b.weekly_n), daily: wilson(b.daily_points, b.daily_n),
  }));
}

/** 일일 시나리오 채점 요약 — 국면별·확신도별·바나 사용 여부·버그 표본·파라미터 버전별 */
export function dailyBreakdown(rows = []) {
  const R = CALIBRATION_RULES;
  const scoredRows = rows.filter(r => OUTCOME_POINTS[r.outcome] !== null && OUTCOME_POINTS[r.outcome] !== undefined);
  const group = keyFn => {
    const m = {};
    for (const r of scoredRows) {
      const k = keyFn(r);
      (m[k] ??= { pts: 0, n: 0 });
      m[k].pts += OUTCOME_POINTS[r.outcome]; m[k].n++;
    }
    return Object.fromEntries(Object.entries(m).map(([k, v]) => [k, { ...wilson(v.pts, v.n), enough: v.n >= R.daily_min_samples }]));
  };
  const clean = scoredRows.filter(r => !(r.bug_flags || []).length);
  const overall = wilson(clean.reduce((a, r) => a + OUTCOME_POINTS[r.outcome], 0), clean.length);
  const conf = group(r => r.confidence || 'unknown');
  const confidence_check = conf.high && conf.medium && conf.high.enough && conf.medium.enough
    ? (conf.high.rate > conf.medium.rate ? '확신도 "높음"이 "보통"보다 더 자주 맞음' : '확신도 "높음"이 "보통"보다 낫지 않음 — 확신도를 다시 보세요')
    : `확신도 비교에는 각 ${R.daily_min_samples}개 이상 필요`;
  return {
    total_rows: rows.length,
    triggered: scoredRows.length,
    not_triggered: rows.length - scoredRows.length,
    overall_clean: overall,
    excluded_bug_rows: scoredRows.length - clean.length,
    by_regime: group(r => r.regime || 'unknown'),
    by_confidence: conf,
    by_vanna_used: group(r => (r.vanna_used ? 'used' : 'not_used')),
    by_bug: group(r => ((r.bug_flags || []).length ? 'bug_affected' : 'clean')),
    by_param_version: group(r => String(r.param_version ?? 0)),
    confidence_check,
  };
}

/** 트리거 진단: 국면 변경 후보가 나온 다음 거래일의 시나리오 적중률 vs 아닌 날 */
function triggerDiagnostics(days = [], daily = []) {
  const sorted = [...days].sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const nextOf = {};
  for (let i = 0; i + 1 < sorted.length; i++) nextOf[sorted[i + 1].date] = sorted[i].status;
  const after = { change_candidate: { pts: 0, n: 0 }, alert: { pts: 0, n: 0 }, none: { pts: 0, n: 0 } };
  for (const r of daily) {
    const st = nextOf[r.date];
    const pts = OUTCOME_POINTS[r.outcome];
    if (!st || pts === null || pts === undefined) continue;
    after[st].pts += pts; after[st].n++;
  }
  const counts = { none: 0, alert: 0, change_candidate: 0 };
  for (const d of sorted) counts[d.status] = (counts[d.status] || 0) + 1;
  return {
    days: sorted.length, counts,
    next_day_hit_rate: Object.fromEntries(Object.entries(after).map(([k, v]) => [k, wilson(v.pts, v.n)])),
  };
}

function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b), m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : round((s[m - 1] + s[m]) / 2, 3);
}
