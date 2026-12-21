// ============================================
// judgment.js — 판단 파라미터 · 채점 기록 · 보정 API (D1)
// worker.js에서 /api/admin/judgment/* 를 이 핸들러로 보냄.
//
//   GET  /api/admin/judgment/params            파라미터 명세 + 현재값 + 버전
//   POST /api/admin/judgment/params            { key, value, reason, source?, suggestion? }  값 하나 변경 (이력 기록)
//   POST /api/admin/judgment/params/reset      { key, reason }  기본값으로 되돌림
//   GET  /api/admin/judgment/history           파라미터 변경 이력
//   POST /api/admin/judgment/preview           { inputs }  저장 없이 국면·바나 관문 미리보기
//   GET  /api/admin/judgment/weekly            주간 기록
//   POST /api/admin/judgment/weekly            { week_start, inputs, regime_final?, notes? }
//   POST /api/admin/judgment/weekly/score      { week_start, outcome:{high,low,close,vix_end} }
//   GET  /api/admin/judgment/days              일별 판독값·트리거
//   POST /api/admin/judgment/days              { date, readings:{close,g_flip,vix_close,gex_weighted,put_oi_peak} }
//   GET  /api/admin/judgment/daily?from=&to=   일일 시나리오
//   POST /api/admin/judgment/daily             { date, scenarios:[{scenario_no,condition_text,expected_text,confidence,invalidation_text?,vanna_used?,bug_flags?}] }
//   POST /api/admin/judgment/daily/score       { id, outcome, notes? }
//   GET  /api/admin/judgment/calibration       보정 보고서 (제안만, 적용은 POST /params 로 원장님이)
//
// 인증: x-admin-secret 이 INIT_SECRET 또는 ADMIN_SECRET 과 같아야 함.
//       둘 다 설정 안 돼 있으면 쓰기·읽기 모두 막음 (공개 저장소의 기본 비밀값으로는 열리지 않게).
// ============================================

import {
  PARAM_SPECS, SPEC_BY_KEY, DEFAULT_PARAMS, REGIMES, OUTCOMES, CONFIDENCES, CALIBRATION_RULES,
  OUTCOME_POINTS, mergeParams, validateParam, classifyRegime, vannaGate, evaluateTriggers,
  scoreWeek, scoreVanna, bugFlags, calibrate,
} from './judgment-core.js';

const PREFIX = '/api/admin/judgment';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, x-admin-secret',
    },
  });
}

export function judgmentAuth(request, env) {
  const allowed = [env.INIT_SECRET, env.ADMIN_SECRET].filter(Boolean);
  if (!allowed.length) return { ok: false, status: 503, error: 'INIT_SECRET 또는 ADMIN_SECRET 을 Workers 비밀값으로 먼저 설정하세요' };
  const got = request.headers.get('x-admin-secret');
  if (!got || !allowed.includes(got)) return { ok: false, status: 401, error: 'Unauthorized' };
  return { ok: true };
}

/** YYYY-MM-DD → 그 주 월요일 */
export function weekStartOf(date) {
  const d = new Date(date + 'T00:00:00Z');
  const dow = d.getUTCDay(); // 0=일
  d.setUTCDate(d.getUTCDate() - ((dow + 6) % 7));
  return d.toISOString().slice(0, 10);
}

const parse = s => { try { return s ? JSON.parse(s) : null; } catch { return null; } };
const nowIso = () => new Date().toISOString();

async function body(request) {
  try { return await request.json(); } catch { return null; }
}

// ── 파라미터 읽기
export async function loadParams(env) {
  const rows = (await env.DB.prepare('SELECT key, value, updated_at FROM judgment_params').all()).results ?? [];
  const stored = Object.fromEntries(rows.map(r => [r.key, r.value]));
  const v = await env.DB.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM judgment_param_history').first();
  return { params: mergeParams(stored), version: v?.v ?? 0, updated: Object.fromEntries(rows.map(r => [r.key, r.updated_at])) };
}

async function setParam(env, key, value, reason, source, suggestion) {
  const { params, version } = await loadParams(env);
  const check = validateParam(key, value, params);
  if (!check.ok) return { ok: false, error: check.error };
  if (!reason || !String(reason).trim()) return { ok: false, error: '바꾸는 이유를 적어 주세요 (이력에 남음)' };
  const old = params[key];
  if (old === check.value) return { ok: false, error: '현재 값과 같습니다' };
  const t = nowIso();
  const next = version + 1;
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO judgment_params (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).bind(key, check.value, t),
    env.DB.prepare(`INSERT INTO judgment_param_history (version, param_key, old_value, new_value, reason, source, suggestion_json, changed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bind(next, key, old, check.value, String(reason).trim().slice(0, 500),
      source, suggestion ? JSON.stringify(suggestion).slice(0, 4000) : null, t),
  ]);
  return { ok: true, key, old_value: old, new_value: check.value, version: next };
}

// ─────────────────────────────────────────────
export async function handleJudgment(path, request, env) {
  const auth = judgmentAuth(request, env);
  if (!auth.ok) return json({ error: auth.error }, auth.status);
  const url = new URL(request.url);
  const sub = path.slice(PREFIX.length) || '/';
  const m = request.method;

  try {
    // ── 파라미터
    if (sub === '/params' && m === 'GET') {
      const { params, version, updated } = await loadParams(env);
      return json({
        version,
        params: PARAM_SPECS.map(s => ({ ...s, value: params[s.key], is_default: params[s.key] === s.default, updated_at: updated[s.key] ?? null })),
        calibration_rules: CALIBRATION_RULES,
      });
    }
    if (sub === '/params' && m === 'POST') {
      const b = await body(request);
      if (!b) return json({ error: 'JSON 본문 필요' }, 400);
      const source = b.source === 'suggestion' ? 'suggestion' : 'manual';
      const r = await setParam(env, b.key, b.value, b.reason, source, source === 'suggestion' ? b.suggestion : null);
      return json(r, r.ok ? 200 : 400);
    }
    if (sub === '/params/reset' && m === 'POST') {
      const b = await body(request);
      const spec = SPEC_BY_KEY[b?.key];
      if (!spec) return json({ error: '알 수 없는 파라미터' }, 400);
      const r = await setParam(env, b.key, spec.default, b.reason || '기본값으로 되돌림', 'reset', null);
      return json(r, r.ok ? 200 : 400);
    }
    if (sub === '/history' && m === 'GET') {
      const rows = (await env.DB.prepare('SELECT * FROM judgment_param_history ORDER BY id DESC LIMIT 200').all()).results ?? [];
      return json({ history: rows.map(r => ({ ...r, suggestion: parse(r.suggestion_json), suggestion_json: undefined })) });
    }

    // ── 미리보기
    if (sub === '/preview' && m === 'POST') {
      const b = await body(request);
      if (!b?.inputs) return json({ error: 'inputs 필요' }, 400);
      const { params } = await loadParams(env);
      return json({ rule: classifyRegime(b.inputs, params), vanna_gate: vannaGate(b.inputs, params), bug_flags: bugFlags(b.inputs.flags) });
    }

    // ── 주간
    if (sub === '/weekly' && m === 'GET') {
      const limit = Math.min(parseInt(url.searchParams.get('limit') ?? '52'), 260);
      const rows = (await env.DB.prepare('SELECT * FROM judgment_weekly ORDER BY week_start DESC LIMIT ?').bind(limit).all()).results ?? [];
      return json({ weeks: rows.map(weekOut) });
    }
    if (sub === '/weekly' && m === 'POST') {
      const b = await body(request);
      if (!b || !DATE_RE.test(b.week_start ?? '')) return json({ error: 'week_start(YYYY-MM-DD) 필요' }, 400);
      if (!b.inputs || typeof b.inputs !== 'object') return json({ error: 'inputs 필요' }, 400);
      if (b.regime_final && !REGIMES.includes(b.regime_final)) return json({ error: `regime_final 은 ${REGIMES.join('/')} 중 하나` }, 400);
      const ws = weekStartOf(b.week_start);
      const { params, version } = await loadParams(env);
      const rule = classifyRegime(b.inputs, params);
      const gate = vannaGate(b.inputs, params);
      const t = nowIso();
      await env.DB.prepare(`INSERT INTO judgment_weekly
        (week_start, inputs_json, regime_rule, regime_final, rule_reasons_json, vanna_gate_json, params_json, param_version, notes, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(week_start) DO UPDATE SET inputs_json = excluded.inputs_json, regime_rule = excluded.regime_rule,
          regime_final = excluded.regime_final, rule_reasons_json = excluded.rule_reasons_json, vanna_gate_json = excluded.vanna_gate_json,
          params_json = excluded.params_json, param_version = excluded.param_version, notes = excluded.notes, updated_at = excluded.updated_at,
          outcome_json = NULL, realized_ratio = NULL, regime_hit = NULL, vanna_hit = NULL, scored_at = NULL`)
        .bind(ws, JSON.stringify(b.inputs), rule.regime, b.regime_final || rule.regime, JSON.stringify(rule.reasons),
          JSON.stringify(gate), JSON.stringify(params), version, b.notes ?? null, t, t).run();
      return json({ ok: true, week_start: ws, regime_rule: rule.regime, regime_final: b.regime_final || rule.regime, rule, vanna_gate: gate,
        bug_flags: bugFlags(b.inputs.flags), param_version: version });
    }
    if (sub === '/weekly/score' && m === 'POST') {
      const b = await body(request);
      const ws = DATE_RE.test(b?.week_start ?? '') ? weekStartOf(b.week_start) : null;
      if (!ws || !b.outcome) return json({ error: 'week_start, outcome 필요' }, 400);
      const row = await env.DB.prepare('SELECT * FROM judgment_weekly WHERE week_start = ?').bind(ws).first();
      if (!row) return json({ error: '그 주의 국면 기록이 없습니다' }, 404);
      const inputs = parse(row.inputs_json);
      const { params } = await loadParams(env);
      const s = scoreWeek(inputs, b.outcome, row.regime_final, params);
      if (!s.scorable) return json({ error: '채점에 필요한 값이 부족합니다 (고가·저가, 되돌림은 종가·VIX 종가도)' }, 400);
      const v = scoreVanna(inputs, b.outcome);
      await env.DB.prepare(`UPDATE judgment_weekly SET outcome_json = ?, realized_ratio = ?, regime_hit = ?, vanna_hit = ?, scored_at = ? WHERE week_start = ?`)
        .bind(JSON.stringify(b.outcome), s.realized_ratio, s.hit ? 1 : 0, v.scorable ? (v.hit ? 1 : 0) : null, nowIso(), ws).run();
      return json({ ok: true, week_start: ws, ...s, vanna: v });
    }

    // ── 일별 판독값·트리거
    if (sub === '/days' && m === 'GET') {
      const rows = (await env.DB.prepare('SELECT * FROM judgment_days ORDER BY date DESC LIMIT 120').all()).results ?? [];
      return json({ days: rows.map(r => ({ ...r, readings: parse(r.readings_json), triggers: parse(r.triggers_json), readings_json: undefined, triggers_json: undefined })) });
    }
    if (sub === '/days' && m === 'POST') {
      const b = await body(request);
      if (!b || !DATE_RE.test(b.date ?? '') || !b.readings) return json({ error: 'date, readings 필요' }, 400);
      const { params } = await loadParams(env);
      const recent = (await env.DB.prepare('SELECT * FROM judgment_days WHERE date < ? ORDER BY date DESC LIMIT 3').bind(b.date).all()).results ?? [];
      const prev = recent[0] ? parse(recent[0].readings_json) : null;
      const recentFired = recent.slice().reverse().map(r => parse(r.triggers_json) ?? []);
      const tr = evaluateTriggers(b.readings, prev, params, recentFired);
      await env.DB.prepare(`INSERT INTO judgment_days (date, week_start, readings_json, triggers_json, trigger_status, created_at)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(date) DO UPDATE SET readings_json = excluded.readings_json,
        triggers_json = excluded.triggers_json, trigger_status = excluded.trigger_status`)
        .bind(b.date, weekStartOf(b.date), JSON.stringify(b.readings), JSON.stringify(tr.fired), tr.status, nowIso()).run();
      return json({ ok: true, date: b.date, ...tr, previous_date: recent[0]?.date ?? null });
    }

    // ── 일일 시나리오
    if (sub === '/daily' && m === 'GET') {
      const from = url.searchParams.get('from'), to = url.searchParams.get('to');
      let q = 'SELECT * FROM judgment_daily', args = [];
      if (DATE_RE.test(from ?? '') && DATE_RE.test(to ?? '')) { q += ' WHERE date BETWEEN ? AND ?'; args = [from, to]; }
      q += ' ORDER BY date DESC, scenario_no ASC LIMIT 500';
      const rows = (await env.DB.prepare(q).bind(...args).all()).results ?? [];
      return json({ scenarios: rows.map(dailyOut) });
    }
    if (sub === '/daily' && m === 'POST') {
      const b = await body(request);
      if (!b || !DATE_RE.test(b.date ?? '') || !Array.isArray(b.scenarios) || !b.scenarios.length) {
        return json({ error: 'date, scenarios[] 필요' }, 400);
      }
      if (b.scenarios.length > 3) return json({ error: '시나리오는 하루 3개까지 (판단 틀 규칙)' }, 400);
      const ws = weekStartOf(b.date);
      const week = await env.DB.prepare('SELECT regime_final FROM judgment_weekly WHERE week_start = ?').bind(ws).first();
      const regime = week?.regime_final ?? b.regime;
      if (!REGIMES.includes(regime)) return json({ error: '이번 주 국면 기록이 없습니다. 주간 국면을 먼저 입력하세요' }, 400);
      const { params, version } = await loadParams(env);
      const t = nowIso();
      const stmts = [];
      for (const [i, s] of b.scenarios.entries()) {
        const no = Number.isInteger(s.scenario_no) ? s.scenario_no : i + 1;
        if (!s.condition_text?.trim() || !s.expected_text?.trim()) return json({ error: `시나리오 ${no}: 조건과 예상을 모두 적어 주세요` }, 400);
        const conf = CONFIDENCES.includes(s.confidence) ? s.confidence : 'medium';
        const flags = Array.isArray(s.bug_flags) ? s.bug_flags.filter(f => typeof f === 'string').slice(0, 5) : [];
        stmts.push(env.DB.prepare(`INSERT INTO judgment_daily
          (date, week_start, scenario_no, regime, condition_text, expected_text, invalidation_text, confidence, vanna_used, bug_flags_json, params_json, param_version, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(date, scenario_no) DO UPDATE SET regime = excluded.regime, condition_text = excluded.condition_text,
            expected_text = excluded.expected_text, invalidation_text = excluded.invalidation_text, confidence = excluded.confidence,
            vanna_used = excluded.vanna_used, bug_flags_json = excluded.bug_flags_json, params_json = excluded.params_json,
            param_version = excluded.param_version, outcome = NULL, score = NULL, scored_at = NULL`)
          .bind(b.date, ws, no, regime, s.condition_text.trim().slice(0, 500), s.expected_text.trim().slice(0, 500),
            s.invalidation_text?.trim()?.slice(0, 500) || null, conf, s.vanna_used ? 1 : 0, JSON.stringify(flags),
            JSON.stringify(params), version, t));
      }
      await env.DB.batch(stmts);
      return json({ ok: true, date: b.date, week_start: ws, regime, count: stmts.length, param_version: version });
    }
    if (sub === '/daily/score' && m === 'POST') {
      const b = await body(request);
      if (!b || !Number.isInteger(b.id) || !OUTCOMES.includes(b.outcome)) return json({ error: `id, outcome(${OUTCOMES.join('/')}) 필요` }, 400);
      const r = await env.DB.prepare('UPDATE judgment_daily SET outcome = ?, score = ?, result_notes = ?, scored_at = ? WHERE id = ?')
        .bind(b.outcome, OUTCOME_POINTS[b.outcome], b.notes?.slice?.(0, 500) ?? null, nowIso(), b.id).run();
      if (!r.meta?.changes) return json({ error: '시나리오를 찾지 못했습니다' }, 404);
      return json({ ok: true, id: b.id, outcome: b.outcome, score: OUTCOME_POINTS[b.outcome] });
    }

    // ── 보정
    if (sub === '/calibration' && m === 'GET') {
      const { params, version } = await loadParams(env);
      const [weeks, history, daily, days] = await Promise.all([
        env.DB.prepare('SELECT * FROM judgment_weekly WHERE outcome_json IS NOT NULL ORDER BY week_start').all(),
        env.DB.prepare('SELECT param_key, changed_at FROM judgment_param_history').all(),
        env.DB.prepare('SELECT * FROM judgment_daily').all(),
        env.DB.prepare('SELECT date, trigger_status FROM judgment_days').all(),
      ]);
      const report = calibrate({
        params,
        weeks: (weeks.results ?? []).map(r => ({ week_start: r.week_start, inputs: parse(r.inputs_json), outcome: parse(r.outcome_json),
          regime_final: r.regime_final, params_snapshot: parse(r.params_json) })),
        history: history.results ?? [],
        daily: (daily.results ?? []).map(dailyOut),
        days: (days.results ?? []).map(d => ({ date: d.date, status: d.trigger_status })),
      });
      return json({ param_version: version, ...report });
    }

    return json({ error: 'Not found' }, 404);
  } catch (err) {
    const msg = String(err?.message ?? err);
    if (/no such table/i.test(msg)) {
      return json({ error: '판단 테이블이 없습니다. cloudflare/migrations/0001_judgment.sql 을 먼저 적용하세요', detail: msg }, 500);
    }
    return json({ error: msg }, 500);
  }
}

function weekOut(r) {
  return {
    week_start: r.week_start, regime_rule: r.regime_rule, regime_final: r.regime_final,
    inputs: parse(r.inputs_json), rule_reasons: parse(r.rule_reasons_json), vanna_gate: parse(r.vanna_gate_json),
    params: parse(r.params_json), param_version: r.param_version, outcome: parse(r.outcome_json),
    realized_ratio: r.realized_ratio, regime_hit: r.regime_hit, vanna_hit: r.vanna_hit, notes: r.notes,
    bug_flags: bugFlags(parse(r.inputs_json)?.flags), created_at: r.created_at, scored_at: r.scored_at,
  };
}

function dailyOut(r) {
  return {
    id: r.id, date: r.date, week_start: r.week_start, scenario_no: r.scenario_no, regime: r.regime,
    condition_text: r.condition_text, expected_text: r.expected_text, invalidation_text: r.invalidation_text,
    confidence: r.confidence, vanna_used: !!r.vanna_used, bug_flags: parse(r.bug_flags_json) ?? [],
    params_snapshot: parse(r.params_json), param_version: r.param_version,
    outcome: r.outcome, score: r.score, result_notes: r.result_notes, created_at: r.created_at, scored_at: r.scored_at,
  };
}

export { DEFAULT_PARAMS };
