// ============================================
// iv-fix.js — 절반으로 저장된 ATM IV 기록 바로잡기 (일회성, 관리자 화면에서 실행)
//
// PR #35 이전 railway/vanna_analyzer.js aggregateByExpiry는 ATM 행사가에 콜·풋 IV 중
// 한쪽만 있을 때도 (콜 IV + 풋 IV) ÷ 2로 계산해서, atm_iv가 실제의 절반으로 저장됐다.
// 그때 iv_skew = (콜 − 풋) ÷ ATM IV도 ±2가 됐다 (전체 OI 1000 미만이면 0).
// 이 값들이 daily_screener_hist(90일 보관)와, 거기서 만든 iv_daily에 남아 있다.
//
// 찾는 방법 (행 하나 = 종목·날짜·만기)
//   1) iv_skew가 정확히 ±2 → 한쪽 IV가 비어 있던 행이다 (콜·풋이 다 있으면 ±2가 나올 수 없다)
//   2) iv_skew가 0이나 비어 있으면 strike_data를 본다. 현재가에 가까운 행사가 3개 중
//      한쪽 IV만 있는 행사가의 IV ÷ 2가 atm_iv와 같고, 양쪽 IV 평균이 atm_iv와 같은
//      행사가는 없을 때만 절반 행으로 본다 (둘 다 맞으면 '애매'로 세고 건드리지 않는다)
//   그 밖의 행(스큐가 0도 ±2도 아닌 행)은 ATM 콜·풋 IV가 둘 다 있었으므로 맞는 값이다.
// 고치는 값
//   atm_iv  = 그 행사가의 한쪽 IV (지금 계산식과 같은 값). 행사가를 못 찾으면 atm_iv × 2
//   iv_skew = 0 (지금 계산식은 한쪽 IV가 없으면 스큐를 0으로 둔다)
//   iv_daily = 고친 그날 만기 행들로 다시 요약 (이미 있는 줄만)
// 백업
//   iv_fix_backup        고치기 전 atm_iv·iv_skew (종목·날짜·만기별, 처음 값만 남김)
//   iv_fix_backup_daily  고치기 전 iv_daily 줄
//   되돌리기(mode=revert)는 백업 값을 그대로 다시 쓰고 백업을 지운다.
// ============================================

import { summarizeIv } from './iv-daily.js';

const TOL = 0.00015;        // 저장 값이 소수 넷째 자리로 반올림돼 있어서 두는 여유
const NEAR_STRIKES = 3;

// row: { atm_iv, iv_skew, strike_data(JSON 문자열 또는 배열), spot_price }
// → null (맞는 값) | { ambiguous: true } | { atm_iv, iv_skew, reason }
export function detectHalved(row) {
  const atm = Number(row?.atm_iv);
  if (!(atm > 0)) return null;
  const skew = row.iv_skew == null ? null : Number(row.iv_skew);
  const skewTwo = skew != null && Math.abs(Math.abs(skew) - 2) < 1e-6;
  if (!skewTwo && skew != null && skew !== 0) return null;

  let strikes = [];
  if (Array.isArray(row.strike_data)) strikes = row.strike_data;
  else if (row.strike_data) { try { strikes = JSON.parse(row.strike_data); } catch (_) { strikes = []; } }
  const spot = Number(row.spot_price);

  let oneSided = null, twoSidedMatch = false;
  if (strikes.length && spot > 0) {
    const near = strikes
      .filter(s => s && s.strike != null)
      .sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot))
      .slice(0, NEAR_STRIKES);
    for (const s of near) {
      const c = s.call_iv > 0 ? Number(s.call_iv) : null;
      const p = s.put_iv  > 0 ? Number(s.put_iv)  : null;
      if (c && p) {
        if (Math.abs((c + p) / 2 - atm) <= TOL) twoSidedMatch = true;
      } else if (c || p) {
        const v = c ?? p;
        if (oneSided == null && Math.abs(v / 2 - atm) <= TOL) oneSided = v;
      }
    }
  }

  const r4 = x => +Number(x).toFixed(4);
  if (skewTwo) return { atm_iv: r4(oneSided ?? atm * 2), iv_skew: 0, reason: 'skew' };
  if (oneSided != null && twoSidedMatch) return { ambiguous: true };
  if (oneSided != null) return { atm_iv: r4(oneSided), iv_skew: 0, reason: 'strike' };
  return null;
}

async function ensureBackupTables(env) {
  await env.DB.batch([
    env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS iv_fix_backup (
        ticker TEXT NOT NULL, date TEXT NOT NULL, expiry_date TEXT NOT NULL,
        old_atm_iv REAL, old_iv_skew REAL, new_atm_iv REAL, new_iv_skew REAL,
        reason TEXT, fixed_at TEXT,
        PRIMARY KEY (ticker, date, expiry_date)
      )`),
    env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS iv_fix_backup_daily (
        ticker TEXT NOT NULL, date TEXT NOT NULL,
        iv30 REAL, iv_front REAL, front_dte INTEGER, skew REAL, spot REAL,
        PRIMARY KEY (ticker, date)
      )`),
  ]);
}

async function runBatches(env, stmts) {
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
}

// GET  /api/admin/iv-fix?mode=dry&after=YYYY-MM-DD&limit=3   점검 (아무것도 바꾸지 않음)
// POST /api/admin/iv-fix?mode=apply&after=...&limit=3         고치기 (백업 먼저)
// POST /api/admin/iv-fix?mode=revert&after=...&limit=3        되돌리기
// 날짜 limit개씩 처리하고 next(다음 after 값)를 돌려준다. next가 null이면 끝.
export async function handleIvFix(env, url, method) {
  const mode  = url.searchParams.get('mode') ?? 'dry';
  const after = url.searchParams.get('after') ?? '';
  const limit = Math.min(10, Math.max(1, parseInt(url.searchParams.get('limit') ?? '3', 10) || 3));
  if (!['dry', 'apply', 'revert'].includes(mode)) return { error: 'mode는 dry, apply, revert 중 하나' };
  if (mode !== 'dry' && method !== 'POST') return { error: '고치기·되돌리기는 POST로만' };
  await ensureBackupTables(env);
  if (mode === 'revert') return revert(env, after, limit);

  const dateRows = await env.DB.prepare(
    'SELECT DISTINCT date FROM daily_screener_hist WHERE date > ? ORDER BY date ASC LIMIT ?'
  ).bind(after, limit).all();
  const dates = (dateRows.results ?? []).map(r => r.date);

  const out = {
    mode, dates, next: dates.length === limit ? dates[dates.length - 1] : null,
    rows: 0, halved: 0, by_reason: { skew: 0, strike: 0 }, ambiguous: 0, already_fixed: 0,
    iv_daily_updated: 0, by_ticker: {}, samples: [],
  };
  const now = new Date().toISOString();

  for (const date of dates) {
    // 스큐가 0이나 비어 있는 행만 strike_data를 읽는다 (나머지는 맞는 값이라 필요 없음)
    const res = await env.DB.prepare(`
      SELECT ticker, expiry_date, dte, atm_iv, iv_skew, spot_price,
             CASE WHEN iv_skew = 0 OR iv_skew IS NULL THEN strike_data END AS strike_data
      FROM daily_screener_hist WHERE date = ?
    `).bind(date).all();
    const rows = res.results ?? [];
    out.rows += rows.length;

    const done = await env.DB.prepare(
      'SELECT ticker, expiry_date FROM iv_fix_backup WHERE date = ?'
    ).bind(date).all();
    const doneSet = new Set((done.results ?? []).map(r => `${r.ticker}|${r.expiry_date}`));

    const fixes = [];
    for (const r of rows) {
      if (doneSet.has(`${r.ticker}|${r.expiry_date}`)) { out.already_fixed++; continue; }
      const f = detectHalved(r);
      if (!f) continue;
      if (f.ambiguous) { out.ambiguous++; continue; }
      fixes.push({ r, f });
      out.halved++;
      out.by_reason[f.reason]++;
      out.by_ticker[r.ticker] = (out.by_ticker[r.ticker] ?? 0) + 1;
      if (out.samples.length < 8) out.samples.push({
        ticker: r.ticker, date, expiry_date: r.expiry_date, dte: r.dte,
        old_atm_iv: r.atm_iv, new_atm_iv: f.atm_iv, old_iv_skew: r.iv_skew,
      });
    }
    if (mode !== 'apply' || !fixes.length) continue;

    const stmts = [];
    for (const { r, f } of fixes) {
      stmts.push(env.DB.prepare(`
        INSERT OR IGNORE INTO iv_fix_backup
          (ticker, date, expiry_date, old_atm_iv, old_iv_skew, new_atm_iv, new_iv_skew, reason, fixed_at)
        VALUES (?,?,?,?,?,?,?,?,?)
      `).bind(r.ticker, date, r.expiry_date, r.atm_iv, r.iv_skew, f.atm_iv, f.iv_skew, f.reason, now));
      stmts.push(env.DB.prepare(
        'UPDATE daily_screener_hist SET atm_iv = ?, iv_skew = ? WHERE ticker = ? AND date = ? AND expiry_date = ?'
      ).bind(f.atm_iv, f.iv_skew, r.ticker, date, r.expiry_date));
    }

    // iv_daily: 고친 종목의 그날 요약을 다시 만든다 (이미 있는 줄만 바꾼다. 없는 줄은 원래 채우기가 고친 값으로 만든다)
    const fixedByKey = new Map(fixes.map(({ r, f }) => [`${r.ticker}|${r.expiry_date}`, f]));
    const tickers = [...new Set(fixes.map(x => x.r.ticker))];
    let hasDaily = new Set();
    try {
      const ex = await env.DB.prepare('SELECT ticker FROM iv_daily WHERE date = ?').bind(date).all();
      hasDaily = new Set((ex.results ?? []).map(r => r.ticker));
    } catch (_) { /* iv_daily 없음 */ }
    for (const t of tickers) {
      if (!hasDaily.has(t)) continue;
      const dayRows = rows.filter(r => r.ticker === t && r.atm_iv != null).map(r => {
        const f = fixedByKey.get(`${r.ticker}|${r.expiry_date}`);
        return { dte: r.dte, atm_iv: f ? f.atm_iv : r.atm_iv, iv_skew: f ? f.iv_skew : r.iv_skew };
      });
      const s = summarizeIv(dayRows);
      if (!s) continue;
      stmts.push(env.DB.prepare(`
        INSERT OR IGNORE INTO iv_fix_backup_daily (ticker, date, iv30, iv_front, front_dte, skew, spot)
        SELECT ticker, date, iv30, iv_front, front_dte, skew, spot FROM iv_daily WHERE ticker = ? AND date = ?
      `).bind(t, date));
      stmts.push(env.DB.prepare(
        'UPDATE iv_daily SET iv30 = ?, iv_front = ?, front_dte = ?, skew = ? WHERE ticker = ? AND date = ?'
      ).bind(s.iv30, s.iv_front, s.front_dte, s.skew, t, date));
      out.iv_daily_updated++;
    }
    await runBatches(env, stmts);
  }
  return out;
}

async function revert(env, after, limit) {
  const dateRows = await env.DB.prepare(
    'SELECT DISTINCT date FROM iv_fix_backup WHERE date > ? ORDER BY date ASC LIMIT ?'
  ).bind(after, limit).all();
  const dates = (dateRows.results ?? []).map(r => r.date);
  let rows = 0, daily = 0;
  for (const date of dates) {
    const b = await env.DB.prepare(
      'SELECT ticker, expiry_date, old_atm_iv, old_iv_skew FROM iv_fix_backup WHERE date = ?'
    ).bind(date).all();
    const d = await env.DB.prepare(
      'SELECT ticker, iv30, iv_front, front_dte, skew FROM iv_fix_backup_daily WHERE date = ?'
    ).bind(date).all();
    const stmts = [];
    for (const r of (b.results ?? [])) {
      stmts.push(env.DB.prepare(
        'UPDATE daily_screener_hist SET atm_iv = ?, iv_skew = ? WHERE ticker = ? AND date = ? AND expiry_date = ?'
      ).bind(r.old_atm_iv, r.old_iv_skew, r.ticker, date, r.expiry_date));
      rows++;
    }
    for (const r of (d.results ?? [])) {
      stmts.push(env.DB.prepare(
        'UPDATE iv_daily SET iv30 = ?, iv_front = ?, front_dte = ?, skew = ? WHERE ticker = ? AND date = ?'
      ).bind(r.iv30, r.iv_front, r.front_dte, r.skew, r.ticker, date));
      daily++;
    }
    stmts.push(env.DB.prepare('DELETE FROM iv_fix_backup WHERE date = ?').bind(date));
    stmts.push(env.DB.prepare('DELETE FROM iv_fix_backup_daily WHERE date = ?').bind(date));
    await runBatches(env, stmts);
  }
  return { mode: 'revert', dates, next: dates.length === limit ? dates[dates.length - 1] : null, rows, iv_daily: daily };
}
