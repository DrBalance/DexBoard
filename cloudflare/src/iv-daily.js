// ============================================
// iv-daily.js — 종목별 일별 IV 요약 (VIX 갭 스캔용)
//
// daily_screener_hist는 만기별 행을 90일만 보관한다. VIX 갭 스캔은 종목마다 하루 한 줄이면
// 충분해서, 그날 만기 행으로 요약값을 만들어 iv_daily에 1년 동안 따로 둔다.
//   iv30:     7일 이상 만기 사이 총분산 보간으로 만든 30일 ATM IV (판단 탭 constantMaturityIv와 같은 식)
//   iv_front: 가장 가까운 만기(2일 이상)의 ATM IV, front_dte: 그 만기까지 남은 날
//   skew:     30일에 가장 가까운 만기의 iv_skew ((OTM 콜 IV − OTM 풋 IV) ÷ ATM IV, 올라가면 콜 쪽)
//   spot:     그날 종목 가격
// 저장: /d1/daily-screener가 매일 한 줄씩, /d1/hist-retention이 지우기 전에 빠진 날을 채운다.
// ============================================

export const IV_DAILY_KEEP_DAYS = 400;   // 약 1년 (거래일 250일 이상)
const CM_MIN_DTE = 7;
const FRONT_MIN_DTE = 2;

let _ready = false;
export async function ensureIvDailyTable(env) {
  if (_ready) return;
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS iv_daily (
      ticker    TEXT NOT NULL,
      date      TEXT NOT NULL,
      iv30      REAL,
      iv_front  REAL,
      front_dte INTEGER,
      skew      REAL,
      spot      REAL,
      PRIMARY KEY (ticker, date)
    )
  `).run();
  _ready = true;
}

// 앞뒤 두 만기 사이 총분산(σ²·T) 선형 보간 (frontend/js/judge-engine.js constantMaturityIv와 같은 식)
export function cmIv(points, targetDays, minDte = CM_MIN_DTE) {
  const pts = (points ?? [])
    .filter(p => p?.atm_iv > 0.05 && p.dte >= minDte)
    .map(p => ({ d: p.dte, iv: p.atm_iv }))
    .sort((a, b) => a.d - b.d);
  if (!pts.length) return null;
  const first = pts[0], last = pts[pts.length - 1];
  if (targetDays <= first.d) return first.d <= targetDays * 1.5 ? first.iv : null;
  if (targetDays >= last.d) return last.d >= targetDays * 0.8 ? last.iv : null;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1];
    if (targetDays < a.d || targetDays > b.d) continue;
    if (b.d === a.d) return (a.iv + b.iv) / 2;
    const wa = a.iv ** 2 * a.d, wb = b.iv ** 2 * b.d;
    const w = wa + (wb - wa) * (targetDays - a.d) / (b.d - a.d);
    return w > 0 ? Math.sqrt(w / targetDays) : null;
  }
  return null;
}

// 그날 만기 행들 [{dte, atm_iv, iv_skew}] → 요약 한 줄 (만들 수 없으면 null)
export function summarizeIv(rows) {
  const iv30 = cmIv(rows, 30);
  if (!(iv30 > 0)) return null;
  const valid = (rows ?? []).filter(r => r?.atm_iv > 0.05 && r.dte >= FRONT_MIN_DTE).sort((a, b) => a.dte - b.dte);
  const front = valid[0] ?? null;
  const sk = (rows ?? []).filter(r => r?.iv_skew != null && isFinite(r.iv_skew) && r.dte >= CM_MIN_DTE)
    .sort((a, b) => Math.abs(a.dte - 30) - Math.abs(b.dte - 30))[0] ?? null;
  const r4 = x => (x == null ? null : +Number(x).toFixed(4));
  return {
    iv30: r4(iv30),
    iv_front: r4(front?.atm_iv ?? null),
    front_dte: front?.dte ?? null,
    skew: r4(sk?.iv_skew ?? null),
  };
}

export function ivDailyStmt(env, ticker, date, s, spot) {
  return env.DB.prepare(`
    INSERT OR REPLACE INTO iv_daily (ticker, date, iv30, iv_front, front_dte, skew, spot)
    VALUES (?,?,?,?,?,?,?)
  `).bind(ticker, date, s.iv30, s.iv_front, s.front_dte, s.skew, spot ?? null);
}

// /d1/daily-screener에서: 그날 행으로 한 줄 저장 (실패해도 수집은 계속)
export async function saveIvDaily(env, ticker, date, rows, spot) {
  const s = summarizeIv(rows);
  if (!s) return false;
  await ensureIvDailyTable(env);
  await ivDailyStmt(env, ticker, date, s, spot).run();
  return true;
}

// /d1/hist-retention에서 지우기 전에: hist에는 있는데 iv_daily에 없는 (종목, 날짜)를 채운다
//   날짜 하나씩 읽어서 메모리를 아낀다
export async function backfillIvDaily(env, { maxDates = 30 } = {}) {   // 하루 30일치씩 (오래된 날부터)
  await ensureIvDailyTable(env);
  const missing = await env.DB.prepare(`
    SELECT DISTINCT h.date FROM daily_screener_hist h
    WHERE NOT EXISTS (SELECT 1 FROM iv_daily v WHERE v.ticker = h.ticker AND v.date = h.date)
    ORDER BY h.date ASC LIMIT ?
  `).bind(maxDates).all();
  let saved = 0;
  for (const { date } of (missing.results ?? [])) {
    const rows = await env.DB.prepare(`
      SELECT ticker, dte, atm_iv, iv_skew, spot_price FROM daily_screener_hist
      WHERE date = ? AND atm_iv IS NOT NULL
    `).bind(date).all();
    const byTicker = new Map();
    for (const r of (rows.results ?? [])) {
      if (!byTicker.has(r.ticker)) byTicker.set(r.ticker, { spot: r.spot_price, rows: [] });
      byTicker.get(r.ticker).rows.push(r);
    }
    const stmts = [];
    for (const [ticker, x] of byTicker) {
      const s = summarizeIv(x.rows);
      if (s) stmts.push(ivDailyStmt(env, ticker, date, s, x.spot));
    }
    for (let i = 0; i < stmts.length; i += 200) await env.DB.batch(stmts.slice(i, i + 200));
    saved += stmts.length;
  }
  const pruned = await env.DB.prepare(
    `DELETE FROM iv_daily WHERE date < date('now', '-' || ? || ' days')`
  ).bind(IV_DAILY_KEEP_DAYS).run();
  return { saved, dates: (missing.results ?? []).length, pruned: pruned.meta?.changes ?? 0 };
}

// GET /api/v2/iv-daily?days=60
//   { items: { SYM: [{date, iv30, iv_front, front_dte, skew, spot}] }, vix: [{date, vix}] }
//   iv_daily에 아직 없는 날은 daily_screener_hist에서 바로 만든다 (채우기 전이라도 화면이 나오게)
export async function handleIvDailyGet(env, url) {
  const days = Math.min(400, Math.max(10, parseInt(url.searchParams.get('days') ?? '60', 10) || 60));
  await ensureIvDailyTable(env);
  const items = {};
  const have = new Set();
  const stored = await env.DB.prepare(`
    SELECT ticker, date, iv30, iv_front, front_dte, skew, spot FROM iv_daily
    WHERE date >= date('now', '-' || ? || ' days') ORDER BY ticker ASC, date ASC
  `).bind(days).all();
  for (const r of (stored.results ?? [])) {
    (items[r.ticker] ??= []).push({ date: r.date, iv30: r.iv30, iv_front: r.iv_front, front_dte: r.front_dte, skew: r.skew, spot: r.spot });
    have.add(`${r.ticker}|${r.date}`);
  }
  try {
    const hist = await env.DB.prepare(`
      SELECT ticker, date, dte, atm_iv, iv_skew, spot_price FROM daily_screener_hist
      WHERE date >= date('now', '-' || ? || ' days') AND atm_iv IS NOT NULL
      ORDER BY ticker ASC, date ASC
    `).bind(Math.min(days, 95)).all();
    const groups = new Map();
    for (const r of (hist.results ?? [])) {
      const k = `${r.ticker}|${r.date}`;
      if (have.has(k)) continue;
      if (!groups.has(k)) groups.set(k, { ticker: r.ticker, date: r.date, spot: r.spot_price, rows: [] });
      groups.get(k).rows.push(r);
    }
    for (const g of groups.values()) {
      const s = summarizeIv(g.rows);
      if (s) (items[g.ticker] ??= []).push({ date: g.date, ...s, spot: g.spot });
    }
    for (const arr of Object.values(items)) arr.sort((a, b) => a.date.localeCompare(b.date));
  } catch (_) { /* hist 없음 — 저장된 것만 */ }

  let vix = [];
  try {
    const v = await env.DB.prepare(`
      SELECT date, vix_close FROM spy_daily_close
      WHERE vix_close IS NOT NULL AND date >= date('now', '-' || ? || ' days') ORDER BY date ASC
    `).bind(days).all();
    vix = (v.results ?? []).map(r => ({ date: r.date, vix: r.vix_close }));
  } catch (_) {}
  return { items, vix };
}
