// ============================================
// index-flow.mjs — 지수 ETF 딜러 델타·만기 주 기록
//
// export-history.mjs가 만든 features.csv·closes.csv(압축 전)에서
// SPY·QQQ(·IWM·DIA, 있으면)의 하루하루 딜러 델타 흐름을 누적 기록하고,
// 두 가지를 채점한다.
//   1. 딜러 델타 하루 변화 → 다음날 수익률
//      (그날 수익률의 영향을 빼고 본 t값도 함께. 2026-12-17 SPY 42일 채점에서 t +2.1)
//   2. 월물 만기(셋째 금요일) 전주·만기 주·다음 주 수익률
//      (카산: 만기 2주는 지지, 만기 뒤는 약세 구간)
//
// 딜러 델타 = 콜 델타 합 − 풋 델타 합 (딜러가 콜을 사고 풋을 판 것으로 보는 관례, $M)
//
// 실행: node scripts/backtest/index-flow.mjs <폴더> [지난 index-history.csv]
// 결과 (같은 폴더)
//   index-history.csv  날짜·종목별 기록 (지난 기록과 합침, 90일 보관 기간을 지나도 남음)
//   index-summary.csv  종목별 딜러 델타 변화 채점
//   index-opex.csv     종목·월물 만기별 전주·만기 주·다음 주 수익률 (주 단위, 진행 중인 주는 다음 실행에서 채워짐)
// ============================================

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { parseCsv, weekKey } from './weekly-signals.mjs';

export const INDEX_SYMBOLS = ['SPY', 'QQQ', 'IWM', 'DIA'];
const num = s => (s === '' || s == null) ? null : Number(s);
const r4 = x => x == null || !Number.isFinite(x) ? null : +x.toFixed(4);

// 그 달 셋째 금요일
export function monthlyExpiry(year, month0) {
  const d = new Date(Date.UTC(year, month0, 1));
  const first = (5 - d.getUTCDay() + 7) % 7;
  return new Date(Date.UTC(year, month0, 1 + first + 14)).toISOString().slice(0, 10);
}

// 종목별 날짜 → 종가
function closeMap(closes, syms) {
  const m = new Map();
  for (const c of closes) {
    if (!syms.includes(c.symbol)) continue;
    const v = num(c.close); if (!(v > 0)) continue;
    if (!m.has(c.symbol)) m.set(c.symbol, new Map());
    m.get(c.symbol).set(c.date, v);
  }
  return m;
}

export const HIST_COLS = ['date', 'symbol', 'close', 'ret1', 'next1', 'dealer_delta', 'dd_change',
  'dd_share', 'charm1d', 'vanna1', 'atm_iv', 'gex_norm', 'opex_phase'];

// 월물 만기 기준 주 구분: pre(만기 전주) · opex(만기 주) · post(만기 다음 주)
export function opexPhase(date) {
  const w = weekKey(date);
  const y = +w.slice(0, 4), m = +w.slice(5, 7) - 1;
  for (const k of [m - 1, m, m + 1]) {
    const d = new Date(Date.UTC(y, k, 1));
    const ex = monthlyExpiry(d.getUTCFullYear(), d.getUTCMonth());
    const diff = Math.round((Date.parse(w) - Date.parse(weekKey(ex))) / (7 * 864e5));
    if (diff === -1) return 'pre';
    if (diff === 0) return 'opex';
    if (diff === 1) return 'post';
  }
  return '';
}

export function indexRows(features, closes, syms = INDEX_SYMBOLS) {
  const cm = closeMap(closes, syms);
  const out = [];
  for (const sym of syms) {
    const C = cm.get(sym); if (!C) continue;
    const days = [...C.keys()].sort();
    const di = new Map(days.map((d, i) => [d, i]));
    const F = features.filter(f => f.symbol === sym && f.dex !== '' && f.dex != null)
      .sort((a, b) => a.date.localeCompare(b.date));
    let prev = null;
    for (const f of F) {
      const i = di.get(f.date);
      const S = C.get(f.date);
      if (i == null || !(S > 0)) { prev = null; continue; }
      const dd = num(f.dex_call) - num(f.dex_put);
      const notional = num(f.oi_notional);
      const p = i > 0 ? C.get(days[i - 1]) : null;
      const n = i + 1 < days.length ? C.get(days[i + 1]) : null;
      // 하루 변화는 바로 앞 거래일 기록이 있을 때만
      const ddChange = prev && di.get(prev.date) === i - 1 ? dd - prev.dd : null;
      out.push({
        date: f.date, symbol: sym, close: S,
        ret1: p ? r4(100 * Math.log(S / p)) : null,
        next1: n ? r4(100 * Math.log(n / S)) : null,
        dealer_delta: r4(dd), dd_change: r4(ddChange),
        dd_share: notional > 0 ? r4(dd / notional) : null,
        charm1d: r4(num(f.charm1d)), vanna1: r4(num(f.vanna1)),
        atm_iv: num(f.atm_iv), gex_norm: num(f.gex_norm), opex_phase: opexPhase(f.date),
      });
      prev = { date: f.date, dd };
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.symbol.localeCompare(b.symbol));
}

// 지난 누적 기록과 합치기: 같은 날짜·종목은 새 값, 새 값의 next1이 비면 옛 값 유지
export function mergeIndexHistory(oldRows, newRows) {
  const m = new Map();
  for (const r of oldRows) {
    const o = { ...r };
    for (const k of HIST_COLS) if (!['date', 'symbol', 'opex_phase'].includes(k)) o[k] = num(o[k]);
    m.set(`${o.date}|${o.symbol}`, o);
  }
  for (const r of newRows) {
    const k = `${r.date}|${r.symbol}`, o = m.get(k);
    const row = { ...r };
    if (o) for (const c of ['next1', 'dd_change', 'ret1']) if (row[c] == null && o[c] != null) row[c] = o[c];
    m.set(k, row);
  }
  return [...m.values()].sort((a, b) => a.date.localeCompare(b.date) || a.symbol.localeCompare(b.symbol));
}

function mean(a) { return a.length ? a.reduce((s, x) => s + x, 0) / a.length : null; }
function corr(a, b) {
  if (a.length < 5) return null;
  const ma = mean(a), mb = mean(b);
  let sab = 0, saa = 0, sbb = 0;
  for (let i = 0; i < a.length; i++) { sab += (a[i] - ma) * (b[i] - mb); saa += (a[i] - ma) ** 2; sbb += (b[i] - mb) ** 2; }
  return saa && sbb ? sab / Math.sqrt(saa * sbb) : null;
}
// y = a + b1·x1 + b2·x2 에서 b2의 t값 (x1 영향을 뺀 x2의 설명력)
export function partialT(y, x1, x2) {
  const n = y.length; if (n < 8) return null;
  const X = y.map((_, k) => [1, x1[k], x2[k]]);
  const A = [0, 1, 2].map(i => [0, 1, 2].map(j => X.reduce((s, r) => s + r[i] * r[j], 0)));
  const v = [0, 1, 2].map(i => X.reduce((s, r, k) => s + r[i] * y[k], 0));
  const det = A[0][0] * (A[1][1] * A[2][2] - A[1][2] * A[2][1]) - A[0][1] * (A[1][0] * A[2][2] - A[1][2] * A[2][0]) + A[0][2] * (A[1][0] * A[2][1] - A[1][1] * A[2][0]);
  if (!det) return null;
  const inv = [0, 1, 2].map(i => [0, 1, 2].map(j =>
    (A[(j + 1) % 3][(i + 1) % 3] * A[(j + 2) % 3][(i + 2) % 3] - A[(j + 1) % 3][(i + 2) % 3] * A[(j + 2) % 3][(i + 1) % 3]) / det));
  const b = [0, 1, 2].map(i => inv[i].reduce((s, c, j) => s + c * v[j], 0));
  const s2 = X.reduce((s, r, k) => s + (y[k] - (b[0] + b[1] * r[1] + b[2] * r[2])) ** 2, 0) / (n - 3);
  const se = Math.sqrt(s2 * inv[2][2]);
  return se > 0 ? b[2] / se : null;
}

export function summarizeIndex(rows) {
  const out = [];
  for (const sym of [...new Set(rows.map(r => r.symbol))].sort()) {
    const R = rows.filter(r => r.symbol === sym && r.dd_change != null && r.next1 != null && r.ret1 != null);
    const up = R.filter(r => r.dd_change > 0), dn = R.filter(r => r.dd_change <= 0);
    const t = partialT(R.map(r => r.next1), R.map(r => r.ret1), R.map(r => r.dd_change));
    const c = corr(R.map(r => r.dd_change), R.map(r => r.next1));
    const all = rows.filter(r => r.symbol === sym);
    out.push({
      symbol: sym, first: all[0]?.date ?? '', last: all.at(-1)?.date ?? '', days: R.length,
      corr_next1: c == null ? null : +c.toFixed(2), t_net_of_today: t == null ? null : +t.toFixed(2),
      dd_up_days: up.length, dd_up_next1_avg: up.length ? +mean(up.map(r => r.next1)).toFixed(3) : null,
      dd_up_hit_pct: up.length ? Math.round(100 * up.filter(r => r.next1 > 0).length / up.length) : null,
      dd_down_days: dn.length, dd_down_next1_avg: dn.length ? +mean(dn.map(r => r.next1)).toFixed(3) : null,
    });
  }
  return out;
}

// 월물 만기별 전주·만기 주·다음 주 수익률 (종가만 쓰므로 옵션 기록이 빈 기간도 계산)
export function opexTable(closes, syms = INDEX_SYMBOLS) {
  const cm = closeMap(closes, syms);
  const out = [];
  for (const sym of syms) {
    const C = cm.get(sym); if (!C) continue;
    const days = [...C.keys()].sort();
    const wLast = new Map();
    for (const d of days) { const w = weekKey(d); if (!wLast.has(w) || wLast.get(w) < d) wLast.set(w, d); }
    const weeks = [...wLast.keys()].sort();
    const wret = i => (i > 0 && i < weeks.length) ? 100 * Math.log(C.get(wLast.get(weeks[i])) / C.get(wLast.get(weeks[i - 1]))) : null;
    const months = new Set(days.map(d => d.slice(0, 7)));
    for (const ym of [...months].sort()) {
      const ex = monthlyExpiry(+ym.slice(0, 4), +ym.slice(5, 7) - 1);
      const i = weeks.indexOf(weekKey(ex));
      if (i < 0) continue;
      const pre = wret(i - 1), op = wret(i), post = i + 1 < weeks.length ? wret(i + 1) : null;
      out.push({
        symbol: sym, expiry: ex, pre_week: r4(pre), opex_week: r4(op), post_week: r4(post),
        two_weeks: pre != null && op != null ? r4(pre + op) : null,
      });
    }
  }
  return out.sort((a, b) => a.expiry.localeCompare(b.expiry) || a.symbol.localeCompare(b.symbol));
}

function toCsv(rows, cols) {
  return cols.join(',') + '\n' + rows.map(r => cols.map(c => r[c] ?? '').join(',')).join('\n') + '\n';
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = process.argv[2] || 'backtest-data';
  const features = parseCsv(readFileSync(join(dir, 'features.csv'), 'utf8'));
  const closes = parseCsv(readFileSync(join(dir, 'closes.csv'), 'utf8'));
  const rows = indexRows(features, closes);
  const histPath = process.argv[3];
  const old = histPath && existsSync(histPath) ? parseCsv(readFileSync(histPath, 'utf8')) : [];
  const all = mergeIndexHistory(old, rows);
  writeFileSync(join(dir, 'index-history.csv'), toCsv(all, HIST_COLS));
  const sum = summarizeIndex(all);
  writeFileSync(join(dir, 'index-summary.csv'), toCsv(sum, ['symbol', 'first', 'last', 'days', 'corr_next1',
    't_net_of_today', 'dd_up_days', 'dd_up_next1_avg', 'dd_up_hit_pct', 'dd_down_days', 'dd_down_next1_avg']));
  const ox = opexTable(closes);
  const oldOpex = histPath ? join(dirname(histPath), 'index-opex.csv') : null;
  if (!ox.length && oldOpex && existsSync(oldOpex)) {
    writeFileSync(join(dir, 'index-opex.csv'), readFileSync(oldOpex, 'utf8'));   // 지수가 없는 실행: 지난 표 그대로
  } else {
    writeFileSync(join(dir, 'index-opex.csv'), toCsv(ox, ['symbol', 'expiry', 'pre_week', 'opex_week', 'post_week', 'two_weeks']));
  }
  console.log(`지수 기록 ${all.length}줄 (이번 ${rows.length}, 지난 ${old.length}), 만기 ${ox.length}줄`);
}
