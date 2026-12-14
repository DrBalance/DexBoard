// /api/admin/judgment/* 흐름 테스트 — 마이그레이션 SQL을 실제로 실행한 메모리 DB 위에서 돌림
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { makeD1 } from './d1-shim.mjs';
import { handleJudgment, weekStartOf } from '../src/judgment.js';

const MIG = fileURLToPath(new URL('../migrations/0001_judgment.sql', import.meta.url));
const SECRET = 'test-secret';

function setup(envExtra = { INIT_SECRET: SECRET }) {
  const env = { DB: makeD1([MIG]), ...envExtra };
  const call = async (method, path, body, secret = SECRET) => {
    const req = new Request('https://x.test' + path, {
      method, headers: { 'Content-Type': 'application/json', ...(secret ? { 'x-admin-secret': secret } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const res = await handleJudgment(new URL(req.url).pathname, req, env);
    return { status: res.status, body: await res.json() };
  };
  return { env, call };
}

const INPUTS = {
  spot: 680, g_flip: 671, gex_weighted: 120, gex_weighted_prev: 130,
  vix_closes: [17.0, 16.6, 16.1, 15.9, 15.5, 15.2], days_to_opex: 4,
  vanna_weighted: 900, otm_put_iv: 0.21, atm_iv: 0.15, expected_iv_change: -0.02,
};

test('인증: 비밀값이 설정 안 돼 있으면 503, 틀리면 401', async () => {
  const open = setup({});
  assert.equal((await open.call('GET', '/api/admin/judgment/params')).status, 503);
  const { call } = setup();
  assert.equal((await call('GET', '/api/admin/judgment/params', null, 'wrong')).status, 401);
  assert.equal((await call('GET', '/api/admin/judgment/params', null, 'drbalance-init-2026')).status, 401);
  assert.equal((await call('GET', '/api/admin/judgment/params')).status, 200);
});

test('weekStartOf: 그 주 월요일', () => {
  assert.equal(weekStartOf('2026-12-14'), '2026-12-14'); // 월
  assert.equal(weekStartOf('2026-12-18'), '2026-12-14'); // 금
  assert.equal(weekStartOf('2026-12-20'), '2026-12-14'); // 일
});

test('파라미터 변경: 이유 필수, 범위 검사, 이력과 버전 증가, 되돌리기', async () => {
  const { call } = setup();
  let r = await call('GET', '/api/admin/judgment/params');
  assert.equal(r.body.version, 0);
  assert.equal(r.body.params.find(p => p.key === 'g_distance_pct').value, 1);

  assert.equal((await call('POST', '/api/admin/judgment/params', { key: 'g_distance_pct', value: 1.25 })).status, 400);
  assert.equal((await call('POST', '/api/admin/judgment/params', { key: 'g_distance_pct', value: 9, reason: 'x' })).status, 400);
  r = await call('POST', '/api/admin/judgment/params', { key: 'g_distance_pct', value: 1.25, reason: '8주 채점 결과', source: 'suggestion', suggestion: { to: 1.25 } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.version, 1);

  r = await call('GET', '/api/admin/judgment/params');
  assert.equal(r.body.version, 1);
  assert.equal(r.body.params.find(p => p.key === 'g_distance_pct').value, 1.25);

  r = await call('POST', '/api/admin/judgment/params/reset', { key: 'g_distance_pct', reason: '원래대로' });
  assert.equal(r.body.new_value, 1);
  r = await call('GET', '/api/admin/judgment/history');
  assert.equal(r.body.history.length, 2);
  assert.equal(r.body.history[0].source, 'reset');
  assert.equal(r.body.history[1].source, 'suggestion');
  assert.deepEqual(r.body.history[1].suggestion, { to: 1.25 });
});

test('주간 → 일일 → 채점 → 보정 흐름, 그때의 파라미터가 기록에 남음', async () => {
  const { call } = setup();
  let r = await call('POST', '/api/admin/judgment/weekly', { week_start: '2026-12-15', inputs: INPUTS });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.week_start, '2026-12-14');
  assert.equal(r.body.regime_rule, 'compression');
  assert.equal(r.body.vanna_gate.use, true);

  // 원장님이 규칙과 다르게 확정할 수도 있음
  r = await call('POST', '/api/admin/judgment/weekly', { week_start: '2026-12-14', inputs: INPUTS, regime_final: 'release' });
  assert.equal(r.body.regime_final, 'release');
  r = await call('POST', '/api/admin/judgment/weekly', { week_start: '2026-12-14', inputs: INPUTS, regime_final: 'nope' });
  assert.equal(r.status, 400);
  await call('POST', '/api/admin/judgment/weekly', { week_start: '2026-12-14', inputs: INPUTS });

  // 파라미터를 바꾼 뒤 일일 시나리오를 적으면 새 버전이 걸림
  await call('POST', '/api/admin/judgment/params', { key: 'vix_flat_pct', value: 4, reason: '테스트' });
  r = await call('POST', '/api/admin/judgment/daily', { date: '2026-12-15', scenarios: [
    { condition_text: '676~686 안', expected_text: '종가 678~684', confidence: 'medium' },
    { condition_text: '686 위 30분 유지', expected_text: '690 전 막힘', confidence: 'low' },
    { condition_text: '676 아래', expected_text: '676 위 회복', confidence: 'medium', bug_flags: ['used_0dte_values'] },
  ] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.regime, 'compression');
  assert.equal(r.body.param_version, 1);
  r = await call('POST', '/api/admin/judgment/daily', { date: '2026-12-15', scenarios: [1, 2, 3, 4].map(i => ({ condition_text: 'a', expected_text: 'b' })) });
  assert.equal(r.status, 400);
  r = await call('POST', '/api/admin/judgment/daily', { date: '2026-12-22', scenarios: [{ condition_text: 'a', expected_text: 'b' }] });
  assert.equal(r.status, 400); // 그 주 국면이 없음

  r = await call('GET', '/api/admin/judgment/daily');
  const ids = r.body.scenarios.map(s => s.id);
  assert.equal(ids.length, 3);
  assert.equal(r.body.scenarios[0].params_snapshot.vix_flat_pct, 4);
  assert.equal((await call('POST', '/api/admin/judgment/daily/score', { id: ids[0], outcome: 'hit' })).body.score, 1);
  assert.equal((await call('POST', '/api/admin/judgment/daily/score', { id: ids[1], outcome: 'not_triggered' })).body.score, null);
  assert.equal((await call('POST', '/api/admin/judgment/daily/score', { id: ids[2], outcome: 'miss' })).status, 200);
  assert.equal((await call('POST', '/api/admin/judgment/daily/score', { id: 9999, outcome: 'miss' })).status, 404);
  assert.equal((await call('POST', '/api/admin/judgment/daily/score', { id: ids[0], outcome: 'maybe' })).status, 400);

  r = await call('POST', '/api/admin/judgment/weekly/score', { week_start: '2026-12-18', outcome: { high: 686, low: 674.1, close: 683, vix_end: 14.8 } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.hit, true);
  assert.ok(Math.abs(r.body.realized_ratio - 0.83) < 0.01);

  r = await call('GET', '/api/admin/judgment/calibration');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.sample.scored_weeks, 1);
  assert.equal(r.body.suggestions.length, 0);
  assert.equal(r.body.daily.triggered, 2);
  assert.equal(r.body.daily.excluded_bug_rows, 1);
  assert.equal(r.body.daily.overall_clean.rate, 1);
  const g = r.body.params.find(p => p.key === 'vix_flat_pct');
  assert.equal(g.status, 'insufficient_data');
  assert.ok(g.in_force.some(b => b.value === 4 && b.daily.n === 2));
});

test('일별 판독값: 트리거 경계와 변경 후보', async () => {
  const { call } = setup();
  const base = { close: 675, g_flip: 671, vix_close: 15, gex_weighted: 100, put_oi_peak: 665 };
  let r = await call('POST', '/api/admin/judgment/days', { date: '2026-12-14', readings: base });
  assert.equal(r.body.status, 'none');
  r = await call('POST', '/api/admin/judgment/days', { date: '2026-12-15', readings: { ...base, vix_close: 17.5 } });
  assert.deepEqual(r.body.fired, ['vix_move']);
  assert.equal(r.body.status, 'alert');
  r = await call('POST', '/api/admin/judgment/days', { date: '2026-12-16', readings: { ...base, vix_close: 20.5 } });
  assert.equal(r.body.status, 'change_candidate'); // 같은 트리거 이틀 연속
  r = await call('GET', '/api/admin/judgment/days');
  assert.equal(r.body.days.length, 3);
});

test('미리보기는 저장하지 않음', async () => {
  const { call } = setup();
  const r = await call('POST', '/api/admin/judgment/preview', { inputs: { ...INPUTS, flags: { putwall_from_card: true } } });
  assert.equal(r.body.rule.regime, 'compression');
  assert.deepEqual(r.body.bug_flags, ['putwall_from_card']);
  assert.equal((await call('GET', '/api/admin/judgment/weekly')).body.weeks.length, 0);
});

test('테이블이 없으면 마이그레이션 안내', async () => {
  const env = { DB: makeD1([]), INIT_SECRET: SECRET };
  const req = new Request('https://x.test/api/admin/judgment/params', { headers: { 'x-admin-secret': SECRET } });
  const res = await handleJudgment('/api/admin/judgment/params', req, env);
  assert.equal(res.status, 500);
  assert.match((await res.json()).error, /0001_judgment\.sql/);
});
