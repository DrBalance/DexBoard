// ============================================
// export-history.mjs — 워커에서 종목별 옵션 기록과 종가를 받아 날짜별 판단 값 CSV로 저장
//
// 실행: node scripts/backtest/export-history.mjs
// 환경변수
//   WORKER_URL   기본 https://drbalance-dex.weoncheonlee.workers.dev
//   SYMBOLS      쉼표로 구분한 종목 (비우면 스크리너 전체)
//   DAYS         기록 기간 (달력일, 최대 90)
//   OUT_DIR      저장 폴더 (기본 backtest-data)
//   CONCURRENCY  동시에 받을 종목 수 (기본 3)
// 결과
//   features.csv  날짜·종목별 판단 값 (features.mjs의 COLUMNS)
//   closes.csv    종목별 종가 (채점용)
//   vix.csv       VIX 일별 종가 (최근 60일, 채점용)
//   meta.csv      종목별 회사 이름·시가총액·그룹 (지금 값, 시총 상위주로 나눠 채점할 때)
//   summary.json  받은 종목 수, 실패 종목, 날짜 범위
// ============================================

import { mkdirSync, writeFileSync, createWriteStream } from 'node:fs';
import { join } from 'node:path';
import { featureRows, COLUMNS, toCsvLine } from './features.mjs';

const WORKER = (process.env.WORKER_URL || 'https://drbalance-dex.weoncheonlee.workers.dev').replace(/\/$/, '');
const DAYS = Math.min(90, Math.max(5, parseInt(process.env.DAYS || '90', 10) || 90));
const OUT = process.env.OUT_DIR || 'backtest-data';
const CONC = Math.max(1, parseInt(process.env.CONCURRENCY || '3', 10) || 3);

async function getJson(url, tries = 3) {
  let last;
  for (let k = 0; k < tries; k++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(180_000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } catch (e) {
      last = e;
      await new Promise(res => setTimeout(res, 3000 * (k + 1)));
    }
  }
  throw last;
}

async function main() {
  mkdirSync(OUT, { recursive: true });

  let symbols = (process.env.SYMBOLS || '').split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
  if (!symbols.length) {
    const j = await getJson(`${WORKER}/api/screener/symbols`);
    symbols = (j.symbols ?? []).map(s => s.symbol).filter(Boolean);
  }
  console.log(`종목 ${symbols.length}개, 기간 ${DAYS}일`);

  // 종가: 기록 시작 전 30거래일(실현변동성) + 채점용 이후 기간까지 넉넉히
  const cj = await getJson(`${WORKER}/api/v2/closes?days=120`);
  const allCloses = cj.closes ?? {};
  const cw = createWriteStream(join(OUT, 'closes.csv'));
  cw.write('symbol,date,close\n');
  for (const sym of symbols) for (const c of (allCloses[sym] ?? [])) cw.write(`${sym},${c.date},${c.close}\n`);
  cw.end();

  // VIX 일별 종가 (조회 탭 D·Van이 VIX 방향으로 칸 색을 뒤집는 것을 채점할 때 씀). 없어도 계속
  try {
    const vj = await getJson(`${WORKER}/d1/spy-daily-close`, 2);
    const vrows = (vj.rows ?? []).filter(r => r.date && r.vix_close != null)
      .sort((a, b) => String(a.date).localeCompare(String(b.date)));
    writeFileSync(join(OUT, 'vix.csv'), 'date,vix_close\n' + vrows.map(r => `${r.date},${r.vix_close}`).join('\n') + '\n');
    console.log(`VIX 일별 종가 ${vrows.length}일`);
  } catch (e) {
    console.log(`VIX 일별 종가 못 받음: ${e.message}`);
  }

  const fw = createWriteStream(join(OUT, 'features.csv'));
  fw.write(COLUMNS.join(',') + '\n');
  const failed = [];
  const metaRows = [];   // 종목별 시가총액·그룹 (지금 값, 시총 상위주로 나눠 채점할 때 씀)
  let done = 0, nRows = 0, minDate = null, maxDate = null;

  async function one(sym) {
    try {
      const j = await getJson(`${WORKER}/api/v2/chains?symbol=${encodeURIComponent(sym)}&days=${DAYS}`);
      const meta = (j.tickers ?? []).find(x => x.symbol === sym);
      if (meta) metaRows.push([sym, meta.company ?? '', meta.market_cap ?? '', meta.groups ?? '']);
      const byDate = {};
      for (const [date, list] of Object.entries(j.history ?? {})) {
        const t = (list ?? []).find(x => x.symbol === sym);
        if (t) byDate[date] = t;
      }
      const rows = featureRows(sym, byDate, allCloses[sym] ?? []);
      for (const r of rows) {
        fw.write(toCsvLine(r) + '\n');
        if (!minDate || r.date < minDate) minDate = r.date;
        if (!maxDate || r.date > maxDate) maxDate = r.date;
      }
      nRows += rows.length;
    } catch (e) {
      failed.push({ symbol: sym, error: String(e?.message ?? e) });
    }
    done++;
    if (done % 25 === 0) console.log(`  ${done}/${symbols.length} (행 ${nRows}, 실패 ${failed.length})`);
  }

  const queue = [...symbols];
  await Promise.all(Array.from({ length: CONC }, async () => {
    while (queue.length) await one(queue.shift());
  }));
  await new Promise(res => fw.end(res));
  const q = v => { const t = String(v); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  writeFileSync(join(OUT, 'meta.csv'), 'symbol,company,market_cap,groups\n'
    + metaRows.sort((a, b) => a[0].localeCompare(b[0])).map(r => r.map(q).join(',')).join('\n') + '\n');
  console.log(`종목 정보 ${metaRows.length}개 (시가총액 있는 종목 ${metaRows.filter(r => r[2] !== '' && r[2] != null).length}개)`);

  const summary = {
    generated_at: new Date().toISOString(), worker: WORKER, days: DAYS,
    symbols: symbols.length, rows: nRows, date_min: minDate, date_max: maxDate, failed,
  };
  writeFileSync(join(OUT, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log(`완료: 행 ${nRows}, ${minDate} ~ ${maxDate}, 실패 ${failed.length}`);
  if (nRows === 0) process.exit(1);
}

main().catch(e => { console.error(e); process.exit(1); });
