-- 판단 틀 파라미터 · 채점 기록 · 보정용 테이블
-- 적용: (원장님이 직접) cd cloudflare && npx wrangler d1 migrations apply options-screener --local   ← 먼저 로컬에서 확인
--       그다음 --remote 로 운영 DB에 적용. 기존 테이블은 건드리지 않음 (새 테이블만 추가).

CREATE TABLE IF NOT EXISTS judgment_params (
  key        TEXT PRIMARY KEY,
  value      REAL NOT NULL,
  updated_at TEXT NOT NULL
);

-- 값이 바뀔 때마다 한 줄. version은 바뀐 순서대로 1, 2, 3 …
CREATE TABLE IF NOT EXISTS judgment_param_history (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  version         INTEGER NOT NULL,
  param_key       TEXT NOT NULL,
  old_value       REAL,
  new_value       REAL NOT NULL,
  reason          TEXT NOT NULL,
  source          TEXT NOT NULL DEFAULT 'manual',   -- manual | suggestion | reset
  suggestion_json TEXT,
  changed_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jph_key ON judgment_param_history (param_key, changed_at);

-- 1층 주간 국면 (월요일 장 전 입력 → 금요일 채점)
CREATE TABLE IF NOT EXISTS judgment_weekly (
  week_start        TEXT PRIMARY KEY,               -- 그 주 월요일 YYYY-MM-DD
  inputs_json       TEXT NOT NULL,
  regime_rule       TEXT NOT NULL,                  -- 규칙이 낸 국면
  regime_final      TEXT NOT NULL,                  -- 원장님이 확정한 국면
  rule_reasons_json TEXT,
  vanna_gate_json   TEXT,
  params_json       TEXT NOT NULL,                  -- 그때 걸려 있던 파라미터 전체
  param_version     INTEGER NOT NULL DEFAULT 0,
  outcome_json      TEXT,
  realized_ratio    REAL,
  regime_hit        INTEGER,
  vanna_hit         INTEGER,
  notes             TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  scored_at         TEXT
);

-- 일별 판독값과 트리거
CREATE TABLE IF NOT EXISTS judgment_days (
  date           TEXT PRIMARY KEY,
  week_start     TEXT NOT NULL,
  readings_json  TEXT NOT NULL,
  triggers_json  TEXT,
  trigger_status TEXT NOT NULL DEFAULT 'none',       -- none | alert | change_candidate
  created_at     TEXT NOT NULL
);

-- 2층 일일 조건부 시나리오 (장 전 입력 → 장 마감 후 채점)
CREATE TABLE IF NOT EXISTS judgment_daily (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  date              TEXT NOT NULL,
  week_start        TEXT NOT NULL,
  scenario_no       INTEGER NOT NULL,
  regime            TEXT NOT NULL,
  condition_text    TEXT NOT NULL,
  expected_text     TEXT NOT NULL,
  invalidation_text TEXT,
  confidence        TEXT NOT NULL DEFAULT 'medium',  -- low | medium | high
  vanna_used        INTEGER NOT NULL DEFAULT 0,
  bug_flags_json    TEXT,
  params_json       TEXT NOT NULL,
  param_version     INTEGER NOT NULL DEFAULT 0,
  outcome           TEXT,                            -- hit | partial | miss | not_triggered
  score             REAL,
  result_notes      TEXT,
  created_at        TEXT NOT NULL,
  scored_at         TEXT,
  UNIQUE (date, scenario_no)
);
CREATE INDEX IF NOT EXISTS idx_jd_week ON judgment_daily (week_start);
