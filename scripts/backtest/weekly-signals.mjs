// ============================================
// weekly-signals.mjs — 주간 신호 기록과 채점
//
// export-history.mjs가 만든 features.csv·closes.csv(압축 전)를 읽어
// 매주 마지막 거래일마다 종목 매매 원칙 신호를 계산하고,
// 1주·4주 뒤 수익률(시장 평균을 뺀 값 포함)로 채점한다.
// 기록에 있는 모든 주를 매번 다시 계산하므로 따로 상태를 저장하지 않는다.
//
// 실행: node scripts/backtest/weekly-signals.mjs <폴더>
// 결과 (같은 폴더)
//   weekly-signals.csv  주·종목·원칙별 신호와 1주·4주 결과
//   weekly-summary.csv  주·원칙별 신호 수, 적중률, 시장 대비 평균
//   weekly-history.csv  두 번째 인자로 지난 누적 파일을 주면, 이번 계산에 없는
//                       옛 주(90일 기록 보관 기간을 지난 주)를 살려 합친 누적 기록
//                       (이때 weekly-summary.csv도 누적 기록으로 만든다)
// 실행: node scripts/backtest/weekly-signals.mjs <폴더> [지난 weekly-history.csv]
//
// 원칙 (판단 틀 문서 "종목 매매 원칙 (시험판)"의 주간판)
//   주간 1σ = 중립대 반폭(하루 1σ) × √5
//   거르기: 앞쪽 만기 IV ÷ 30일 IV > 1.2(이벤트), |GEX 순비율| < 15%
//   지수 충돌: SPY 순비율 < 0 인데 종목 순비율 > 0
//   R1S/R1L 양감마 되돌림: 순비율 ≥ 20%, 플립 위, IV ≥ 5일 실현, 지수 충돌 없음,
//            이번 주 +1σ 이상 → 하락(S) / −1σ 이하 → 상승(L)
//   R2  콜월 하락: R1 조건(주간 움직임 무관) + 콜월이 현재가 위 2σ 안 + 다음 만기 14일 안 → 하락
//   R3  음감마 추세 추종: 순비율 < 0, 플립 아래, 21일 실현 > IV, SPY 순비율 < 0, 이번 주 상승 → 하락 (1주 안 정리)
//   R4  플립 회복: 지난주 플립 아래 → 이번 주 플립 위, 거르기 통과 → 상승
//   N   음감마 급등 추종(관찰): 순비율 < 0, 플립 아래, 이번 주 +1σ 이상 → 상승
// ============================================

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export function parseCsv(text) {
  const lines = text.trim().split('\n');
  const head = lines[0].split(',');
  return lines.slice(1).map(l => {
    const v = l.split(',');
    const o = {};
    head.forEach((h, i) => { o[h] = v[i] ?? ''; });
    return o;
  });
}
const num = s => (s === '' || s == null) ? null : Number(s);

// 금요일로 끝나는 주의 키 (그 주 금요일 날짜)
export function weekKey(dateStr) {
  const d = new Date(dateStr + 'T00:00:00Z');
  const wd = d.getUTCDay();               // 0=일 … 5=금 6=토
  const add = (5 - wd + 7) % 7;
  d.setUTCDate(d.getUTCDate() + add);
  return d.toISOString().slice(0, 10);
}

export const DIR = { R1S: -1, R1L: 1, R2: -1, R3: -1, R4: 1, N: 1 };
export const RULE_NAMES = {
  R1S: '1. 양감마 되돌림 (급등 뒤 하락)', R1L: '1. 양감마 되돌림 (급락 뒤 상승)',
  R2: '2. 콜월 하락', R3: '3. 음감마 추세 추종 (반등 매도)', R4: '4. 플립 회복 뒤 상승',
  N: '관찰: 음감마 급등 추종',
};

export function weeklySignals(features, closes) {
  // 종가: 종목별 날짜 → 종가, 주별 마지막 거래일
  const bySym = new Map();
  const weekLast = new Map();             // 주 → 그 주 마지막 거래일(전체 종목 기준)
  for (const c of closes) {
    const v = num(c.close); if (!(v > 0)) continue;
    if (!bySym.has(c.symbol)) bySym.set(c.symbol, new Map());
    bySym.get(c.symbol).set(c.date, v);
    const w = weekKey(c.date);
    if (!weekLast.has(w) || weekLast.get(w) < c.date) weekLast.set(w, c.date);
  }
  const weeks = [...weekLast.keys()].sort();
  const wEnd = weeks.map(w => weekLast.get(w));
  const wIdx = new Map(wEnd.map((d, i) => [d, i]));
  const wclose = (sym, i) => (i >= 0 && i < wEnd.length) ? (bySym.get(sym)?.get(wEnd[i]) ?? null) : null;
  const fwd = (sym, i, k) => {
    const a = wclose(sym, i), b = wclose(sym, i + k);
    return (a && b) ? Math.log(b / a) : null;
  };
  // 시장 평균 (전 종목 단순 평균)
  const mkt = {};
  for (const k of [1, 4]) {
    mkt[k] = wEnd.map((_, i) => {
      let s = 0, n = 0;
      for (const sym of bySym.keys()) { const r = fwd(sym, i, k); if (r != null) { s += r; n++; } }
      return n ? s / n : null;
    });
  }

  // 판단 값: 주 마지막 거래일 행만
  const feat = new Map();                 // `${sym}|${i}` → row
  const spyGn = new Map();
  for (const f of features) {
    const i = wIdx.get(f.date);
    if (i == null) continue;
    feat.set(`${f.symbol}|${i}`, f);
    if (f.symbol === 'SPY') spyGn.set(i, num(f.gex_norm));
  }

  const out = [];
  for (const [key, f] of feat) {
    const [sym, is] = key.split('|'); const i = Number(is);
    if (sym === 'SPY') continue;
    const S = num(f.close), prevC = wclose(sym, i - 1);
    if (!(S > 0) || !(prevC > 0)) continue;
    const band = num(f.band_pct); if (!(band > 0)) continue;
    const sw = band * Math.sqrt(5);
    const r0 = Math.log(S / prevC), z0 = r0 / sw;
    const gn = num(f.gex_norm) ?? 0, pos = f.position;
    const iv = num(f.atm_iv), rv5 = num(f.rv5), rv21 = num(f.rv21);
    const fr = num(f.front_ratio);
    const event = fr != null && fr > 1.2;
    const ok = !event && Math.abs(gn) >= 0.15;
    const sg = spyGn.get(i);
    const clash = sg != null && sg < 0 && gn > 0;
    const pg = gn >= 0.20 && pos === 'above' && iv != null && rv5 != null && iv >= rv5;
    const ng = gn < 0 && pos === 'below';
    const cw = num(f.call_wall);
    const expDays = f.next_expiry ? (Date.parse(f.next_expiry) - Date.parse(f.date)) / 864e5 : null;
    const nearWall = cw != null && cw > S && (cw - S) / S <= 2 * sw && expDays != null && expDays <= 14;
    const prev = feat.get(`${sym}|${i - 1}`);
    const prevDist = prev ? num(prev.dist_pct) : null, dist = num(f.dist_pct);

    const rules = [];
    if (ok && !clash && pg && z0 >= 1) rules.push('R1S');
    if (ok && !clash && pg && z0 <= -1) rules.push('R1L');
    if (ok && !clash && pg && nearWall) rules.push('R2');
    if (ok && ng && rv21 != null && iv != null && rv21 > iv && sg != null && sg < 0 && r0 > 0) rules.push('R3');
    if (ok && prevDist != null && dist != null && prevDist < 0 && dist > 0) rules.push('R4');
    if (ng && z0 >= 1) rules.push('N');

    for (const rule of rules) {
      const d = DIR[rule];
      const row = {
        week: weeks[i], date: f.date, symbol: sym, rule, dir: d > 0 ? 'long' : 'short',
        close: S, week_move_sigma: +z0.toFixed(2), gex_norm: gn, flip: num(f.flip), call_wall: cw,
      };
      for (const k of [1, 4]) {
        const r = fwd(sym, i, k), m = mkt[k][i];
        row[`ret${k}w`] = r == null ? null : +(d * r * 100).toFixed(2);
        row[`ex${k}w`] = (r == null || m == null) ? null : +(d * (r - m) * 100).toFixed(2);
      }
      out.push(row);
    }
  }
  out.sort((a, b) => a.week.localeCompare(b.week) || a.rule.localeCompare(b.rule) || a.symbol.localeCompare(b.symbol));
  return out;
}

// 지난 누적 기록과 합치기: 이번 계산에 있는 주는 새 값으로, 없는 주는 옛 값 유지
export function mergeHistory(oldRows, newRows) {
  const weeks = new Set(newRows.map(r => r.week));
  const kept = oldRows.filter(r => !weeks.has(r.week)).map(r => {
    const o = { ...r };
    for (const k of ['close', 'week_move_sigma', 'gex_norm', 'flip', 'call_wall', 'ret1w', 'ex1w', 'ret4w', 'ex4w']) o[k] = num(o[k]);
    return o;
  });
  return [...kept, ...newRows].sort((a, b) => a.week.localeCompare(b.week) || a.rule.localeCompare(b.rule) || a.symbol.localeCompare(b.symbol));
}

export function summarize(signals) {
  const g = new Map();
  for (const s of signals) {
    const k = `${s.week}|${s.rule}`;
    if (!g.has(k)) g.set(k, []);
    g.get(k).push(s);
  }
  const rows = [];
  for (const [k, list] of [...g].sort()) {
    const [week, rule] = k.split('|');
    const row = { week, rule, signals: list.length };
    for (const h of [1, 4]) {
      const done = list.filter(s => s[`ret${h}w`] != null);
      row[`scored${h}w`] = done.length;
      row[`hit${h}w_pct`] = done.length ? Math.round(100 * done.filter(s => s[`ret${h}w`] > 0).length / done.length) : null;
      row[`ex${h}w_avg`] = done.length ? +(done.reduce((a, s) => a + (s[`ex${h}w`] ?? 0), 0) / done.length).toFixed(2) : null;
    }
    rows.push(row);
  }
  return rows;
}

function toCsv(rows, cols) {
  return cols.join(',') + '\n' + rows.map(r => cols.map(c => r[c] ?? '').join(',')).join('\n') + '\n';
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = process.argv[2] || 'backtest-data';
  const features = parseCsv(readFileSync(join(dir, 'features.csv'), 'utf8'));
  const closes = parseCsv(readFileSync(join(dir, 'closes.csv'), 'utf8'));
  const SIG_COLS = ['week', 'date', 'symbol', 'rule', 'dir', 'close', 'week_move_sigma', 'gex_norm', 'flip', 'call_wall', 'ret1w', 'ex1w', 'ret4w', 'ex4w'];
  const sig = weeklySignals(features, closes);
  writeFileSync(join(dir, 'weekly-signals.csv'), toCsv(sig, SIG_COLS));
  let all = sig;
  const histPath = process.argv[3];
  if (histPath) {
    const old = existsSync(histPath) ? parseCsv(readFileSync(histPath, 'utf8')) : [];
    all = mergeHistory(old, sig);
    writeFileSync(join(dir, 'weekly-history.csv'), toCsv(all, SIG_COLS));
    console.log(`누적 기록 ${all.length}건 (지난 기록 ${old.length}건)`);
  }
  const sum = summarize(all);
  writeFileSync(join(dir, 'weekly-summary.csv'), toCsv(sum,
    ['week', 'rule', 'signals', 'scored1w', 'hit1w_pct', 'ex1w_avg', 'scored4w', 'hit4w_pct', 'ex4w_avg']));
  console.log(`주간 신호 ${sig.length}건, 주·원칙 ${sum.length}줄`);
}
