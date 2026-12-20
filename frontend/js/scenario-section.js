// ============================================
// scenario-section.js — 마켓 탭 '베팅 시나리오 (주간·월말)'
//
// 계산은 scenario-engine.js. 데이터:
//   loadMarketContext()          지수(SPX+SPY, SPY 단위) 체인·국면·바나 관문 (하루 한 번 수집)
//   /api/v2/spy-daily            SPY·VIX 일별 종가 (채점·하락 신호)
//   /api/scenario-log            고정한 카드와 채점 (D1 scenario_log)
// 고정: 주간은 그 주 월요일 09:35 ET 이후 처음 연 때, 월말은 만기 주 월요일 이후 처음 연 때 저장한다
//   (fix=true → 처음 것을 지킨다). 기간이 끝나면 채점을 덮어써 저장한다.
// 가격은 SPY 단위로 계산하고 SPX 값을 함께 보여 준다.
// ============================================
import { CF_API, CRON_SECRET } from './config.js';
import { analyze, COMBO_SYMBOL } from './judge-engine.js';
import { loadMarketContext } from './tabs/judge.js';
import {
  activeMonth, pendingMonth, monthCalendar, monthEndScenario, weeklyCard, weeklyProgress, weekStart, weekEnd, isTradingDay, nextTradingDay,
} from './scenario-engine.js';

let _el = null;
let _loading = false;

export function initScenarioSection(el) {
  _el = el;
  if (!_el) return;
  _el.innerHTML = `<div class="loading"><div class="spinner"></div>Loading…</div>`;
  _load();
}
export function refreshScenarioSection() {
  if (_el && !_loading) _load();
}

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const pct = (v, d = 2) => v == null ? '—' : `${v >= 0 ? '+' : ''}${(v * 100).toFixed(d)}%`;
const pts = v => v == null ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(2)}`;
const md = s => s ? `${Number(s.slice(5, 7))}/${Number(s.slice(8, 10))}` : '—';
const DOW = ['일', '월', '화', '수', '목', '금', '토'];
const mdw = s => s ? `${md(s)}(${DOW[new Date(s + 'T12:00:00Z').getUTCDay()]})` : '—';

function _etNow() {
  const now = Date.now();
  const today = new Date(now).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false })
    .formatToParts(new Date(now)).map(x => [x.type, x.value]));
  return { now, today, min: (Number(p.hour) % 24) * 60 + Number(p.minute) };
}

async function _getJson(url) {
  const r = await fetch(url).catch(() => null);
  if (!r?.ok) return null;
  return r.json().catch(() => null);
}
async function _saveLog(body) {
  try {
    const r = await fetch(`${CF_API}/d1/scenario-log`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-cron-secret': CRON_SECRET },
      body: JSON.stringify(body),
    });
    return r.ok ? await r.json().catch(() => null) : null;
  } catch { return null; }
}

async function _load() {
  _loading = true;
  try {
    const { now, today, min } = _etNow();
    const [mk, daily, wLog, mLog] = await Promise.all([
      loadMarketContext(),
      _getJson(`${CF_API}/api/v2/spy-daily?days=100`),
      _getJson(`${CF_API}/api/scenario-log?kind=weekly&limit=8`),
      _getJson(`${CF_API}/api/scenario-log?kind=monthly&limit=6`),
    ]);
    const rows = daily?.items ?? [];
    const t = mk?.idxTicker;
    const m = t ? analyze(t, { ...mk.ctxBase, nowMs: now, closes: mk.idxCloses?.length ? mk.idxCloses : null }) : null;
    const ratio = t?.symbol === COMBO_SYMBOL && mk.combo?.ratio > 0 ? mk.combo.ratio : null;
    let weekly = wLog?.items ?? [];
    let monthly = mLog?.items ?? [];

    // ── 주간: 고정 카드 찾기, 없으면 만들고 (월요일 09:35 ET 지났으면) 저장 ──
    //   주말이나 그 주 마지막 거래일 마감 뒤에는 다음 주 미리보기
    const afterClose = isTradingDay(today) && min >= 16 * 60;
    const weekOver = !isTradingDay(today) ? today > weekEnd(today) || weekStart(today) > today
      : (today === weekEnd(today) && afterClose);
    const wDay = weekOver ? nextTradingDay(today) : today;
    const wk = weekStart(wDay);
    let wStored = weekly.find(x => x.date === wk) ?? null;
    let wCard = wStored?.card ?? null;
    let wPreview = false;
    if (!wCard && t && m) {
      wCard = weeklyCard(t, m, wDay, now, { afterClose: wDay === today && afterClose });
      const canFix = wCard && (today > wk || (today === wk && min >= 9 * 60 + 35));
      if (canFix) {
        const r = await _saveLog({ date: wk, kind: 'weekly', fix: true, card: wCard });
        if (r?.changed === 0) {        // 다른 기기가 먼저 고정함 → 그걸 쓴다
          const again = await _getJson(`${CF_API}/api/scenario-log?kind=weekly&limit=8`);
          weekly = again?.items ?? weekly;
          wCard = weekly.find(x => x.date === wk)?.card ?? wCard;
        } else if (r?.ok) {
          weekly = [{ date: wk, kind: 'weekly', card: wCard }, ...weekly.filter(x => x.date !== wk)];
        }
      } else {
        wPreview = true;
      }
    }
    const wProg = wCard ? weeklyProgress(wCard, rows) : null;
    // 끝난 주 채점 저장 (아직 없으면)
    for (const it of weekly) {
      if (it.score || !it.card) continue;
      const p = weeklyProgress(it.card, rows);
      if (p?.complete) { it.score = p; _saveLog({ date: it.date, kind: 'weekly', card: it.card, score: p }); }
    }

    // ── 월말 ──
    const cal = activeMonth(today);
    let mStored = monthly.find(x => x.date === cal.weekMon) ?? null;
    let mCard = mStored?.card ?? null;
    const flipBelow = m?.position === 'below';
    if (!mCard) {
      mCard = { cal, levels: m ? { callWall: m.callWall, putPeak: m.putPeak, flip: m.flip, spot: m.spot } : null, fixedDay: today };
      if (today >= cal.weekMon) {
        const r = await _saveLog({ date: cal.weekMon, kind: 'monthly', fix: true, card: mCard });
        if (r?.changed === 0) {
          const again = await _getJson(`${CF_API}/api/scenario-log?kind=monthly&limit=6`);
          monthly = again?.items ?? monthly;
          mCard = monthly.find(x => x.date === cal.weekMon)?.card ?? mCard;
        } else if (r?.ok) {
          monthly = [{ date: cal.weekMon, kind: 'monthly', card: mCard }, ...monthly.filter(x => x.date !== cal.weekMon)];
        }
      }
    }
    const mNow = monthEndScenario(cal, rows, today, { flipBelow });
    // 만기는 지났고 월말이 남은 달 → 한 줄 결과
    const pc = pendingMonth(today);
    const mPrev = pc ? monthEndScenario(pc, rows, today) : null;
    for (const it of monthly) {
      if (it.score || !it.card?.cal) continue;
      const c = it.card.cal;
      const r = monthEndScenario(monthCalendar(Number(c.opex.slice(0, 4)), Number(c.opex.slice(5, 7)) - 1), rows, today);
      if (r.score.complete) { it.score = { ...r.score, scen: r.scen, aSwitch: r.aSwitch, bEntry: r.bEntry }; _saveLog({ date: it.date, kind: 'monthly', card: it.card, score: it.score }); }
    }

    _render({ today, ratio, m, rows, wCard, wPreview, wProg, weekly, cal, mCard, mNow, mPrev, monthly });
  } catch (e) {
    console.warn('[scenario] 불러오기 실패', e);
    if (_el) _el.innerHTML = `<div class="jd-status jd-err" style="padding:12px 16px">시나리오를 불러오지 못했습니다: ${esc(e.message)}</div>`;
  } finally {
    _loading = false;
  }
}

function _px(v, ratio) {
  if (v == null || !isFinite(v)) return '—';
  const spy = Number(v).toFixed(Number.isInteger(+v) ? 0 : 2);
  return ratio ? `${spy} <span class="sc-muted">(SPX ${Math.round(v * ratio).toLocaleString('en-US')})</span>` : spy;
}

function _render(d) {
  if (!_el) return;
  _el.innerHTML = `<div class="sc-wrap">${_weeklyHtml(d)}<div style="height:14px"></div>${_monthlyHtml(d)}</div>`;
}

// ─── 주간 ────────────────────────────────────────────────────────
function _weeklyHtml({ wCard: c, wPreview, wProg: p, weekly, ratio, label = '' }) {
  if (!c) return `<div class="sc-scen-title">주간</div><div class="sc-muted">지수 체인이 없어 주간 카드를 만들지 못했습니다.</div>`;
  const dir = c.base?.dir;
  const baseTgt = c.base?.kind === 'pin' ? c.pin?.strike : dir === 'up' ? c.upper?.strike : dir === 'down' ? c.lower?.strike : null;
  const altTgt = c.base?.kind === 'pin' ? null : dir === 'up' ? c.lower?.strike : dir === 'down' ? c.upper?.strike : null;
  const baseText = c.base?.kind === 'vanna'
    ? (dir ? `IV가 계속 ${dir === 'up' ? '빠지면 딜러 되사기로 위 목표' : '오르면 딜러 매도로 아래 목표'} ${_px(baseTgt, ratio)}` : '바나가 중요한 주. IV 방향이 정해지는 쪽 목표로 (VIX 하락 → 위, 상승 → 아래)')
    : c.base?.kind === 'pin' ? `범위 안 되돌림, 금요일 피닝 ${_px(c.pin?.strike, ratio)}`
    : c.regime === 'expand' ? `레벨을 깨면 추세 추종, 아래 목표 ${_px(c.lower?.strike, ratio)}`
    : c.regime === 'revert' ? `플립 재탈환 확인 뒤 위 목표 ${_px(c.upper?.strike, ratio)}`
    : '비중을 줄이고 플립 중립대 이탈을 확인한 뒤 그 방향으로';
  const altText = altTgt != null
    ? `딜러 포지션이 반대면 ${dir === 'up' ? '아래' : '위'} 목표 ${_px(altTgt, ratio)}`
    : '범위 이탈: 종가가 플립 중립대 밖에서 이틀 버티면 그 방향으로';
  const sw = [];
  if (p?.switchFlip) sw.push(`플립 중립대 밖 이틀 ${mdw(p.switchFlip)}`);
  if (p?.switchVix) sw.push(`VIX 하루 2pt 반대 ${mdw(p.switchVix)}`);
  const switched = sw.length > 0;
  const past = weekly.filter(x => x.score && x.date !== c.week).slice(0, 6);
  return `
  <div class="sc-scen-title">${esc(label)}주간 · ${mdw(c.week)} ~ ${mdw(c.end)}</div>
  <div class="sc-meta">${wPreview ? '미리보기 (월요일 09:35 ET에 고정)' : `${mdw(c.fixedDay)} 고정`} · ${esc(c.symbol ?? 'SPY')} ${c.spot0} · 주간 만기 IV ${(c.atmIv * 100).toFixed(1)}% · ${c.days}거래일</div>
  <div class="sc-grid">
    <div class="sc-box"><div class="sc-lab">1σ 범위</div><div class="sc-val">${c.band.lo.toFixed(1)} ~ ${c.band.hi.toFixed(1)}</div><div class="sc-sub">±${(c.sigmaPct * 100).toFixed(2)}%</div></div>
    <div class="sc-box${dir === 'up' ? ' sc-on' : ''}"><div class="sc-lab">위 목표 · IV 하락 때</div><div class="sc-val up">${_px(c.upper?.strike, ratio)}</div><div class="sc-sub">${c.upper ? `IV 1pt 하락 때 딜러 ${c.upper.vannaM >= 0 ? '매수' : '매도'} $${Math.abs(c.upper.vannaM)}M` : '범위 안에 없음'}</div></div>
    <div class="sc-box${dir === 'down' ? ' sc-on' : ''}"><div class="sc-lab">아래 목표 · IV 상승 때</div><div class="sc-val down">${_px(c.lower?.strike, ratio)}</div><div class="sc-sub">${c.lower ? `IV 1pt 상승 때 딜러 ${c.lower.vannaM >= 0 ? '매도' : '매수'} $${Math.abs(c.lower.vannaM)}M` : '범위 안에 없음'}</div></div>
    <div class="sc-box${c.base?.kind === 'pin' ? ' sc-on' : ''}"><div class="sc-lab">피닝 (양감마 최대)</div><div class="sc-val">${_px(c.pin?.strike, ratio)}</div><div class="sc-sub">${c.pin ? `GEX $${c.pin.gexM}M` : '범위 안 양감마 없음'}</div></div>
  </div>
  <div class="sc-scen${switched ? '' : ' sc-on'}"><div class="sc-lab">기본 · ${esc(c.base?.why ?? '')}</div>${baseText}</div>
  <div class="sc-scen${switched ? ' sc-on' : ''}"><div class="sc-lab">대체</div>${altText}</div>
  <div class="sc-track">전환 조건: 종가가 플립 중립대 밖 반대쪽에서 이틀, 또는 VIX가 하루 2포인트 넘게 반대로 → ${switched ? `<b>전환 ${esc(sw.join(', '))}</b>` : '아직 없음'}</div>
  ${p?.days ? `<div class="sc-track">이번 주 ${esc(c.symbol ?? 'SPY')} 종가 ${pct(p.weekRet)} (${p.days}일) · 위 목표 ${p.hitUp == null ? '—' : p.hitUp ? '도달' : '미도달'} · 아래 목표 ${p.hitDown == null ? '—' : p.hitDown ? '도달' : '미도달'}${p.endVsPin != null ? ` · 금요일 종가 − 피닝 ${pts(p.endVsPin)}` : ''} (종가 기준)</div>` : ''}
  ${past.length ? `<div class="sc-log"><div class="sc-lab">지난 주 채점</div><div class="jd-table-wrap"><table class="data-table sc-table"><thead><tr><th>주</th><th>기본</th><th>위 도달</th><th>아래 도달</th><th>전환</th><th>주간</th></tr></thead><tbody>
    ${past.map(x => `<tr><td>${md(x.date)}</td><td>${esc(_baseShort(x.card))}</td><td>${x.score.hitUp ? '○' : '×'}</td><td>${x.score.hitDown ? '○' : '×'}</td><td>${x.score.switchFlip || x.score.switchVix ? md(x.score.switchFlip ?? x.score.switchVix) : '—'}</td><td>${pct(x.score.weekRet, 1)}</td></tr>`).join('')}
  </tbody></table></div></div>` : ''}`;
}
// 조회 탭(종목)에서도 같은 그림을 쓴다
export { _weeklyHtml as weeklyHtml, _monthlyHtml as monthlyHtml, _saveLog as saveScenarioLog, _getJson as getScenarioJson };

function _baseShort(c) {
  const b = c?.base;
  if (!b) return '—';
  if (b.kind === 'vanna') return `바나 ${b.dir === 'up' ? '위' : b.dir === 'down' ? '아래' : '방향 대기'}`;
  if (b.kind === 'pin') return '피닝';
  return c.regime ?? '국면';
}

// ─── 월말 ────────────────────────────────────────────────────────
// 만기가 지난 달 한 줄: 하락 신호가 없으면 결과만, 있으면 월말까지 반등을 따라감
function _prevMonthLine(p, sym) {
  const c = p.cal, sc = p.score;
  const mon = `${Number(c.month.slice(5, 7))}월`;
  if (sc.weekRet == null) return `${mon}: 만기 주 종가가 없어 판정하지 못했어요`;
  const week = `만기 주 ${sym} ${pct(sc.weekRet)}`;
  if (!p.decline) {
    return sc.weekRet >= 0
      ? `${mon}: ${week}, 하락 신호 없음 → 기본(바나 지지) 맞았어요`
      : `${mon}: ${week}, 하락 신호 기준에는 못 미쳤지만 바나 지지는 약했어요`;
  }
  const run = sc.opexToEnd != null ? ` 만기 종가 → ${sc.complete ? '월말' : '오늘'} ${pct(sc.opexToEnd)}.` : '';
  let step = '';
  if (c.type === 'A') {
    step = p.aSwitch ? (p.aSwitch.kept ? ` ${mdw(p.aSwitch.date)} VIX가 만기일 종가 아래로 내려와 반등을 이어 갔어요.` : ` 3거래일 동안 VIX가 안 내려와 ${mdw(p.aSwitch.date)}에 반등을 접었어요.`)
      : ' 3거래일 안에 VIX가 만기일 종가 아래로 오는지 보고 있어요.';
  } else {
    step = p.bEntry ? ` ${mdw(p.bEntry.date)} VIX 하락 확인으로 들어간 자리 (${sym} ${p.bEntry.close})${sc.bEntryToEnd != null ? `, 그 뒤 ${pct(sc.bEntryToEnd)}` : ''}.`
      : ` ${mdw(c.vix)} VIX 만기 뒤 VIX가 빠지는 날을 기다리고 있어요.`;
  }
  return `${mon}: ${week}, VIX ${pts(sc.vixChg)} → <b>하락 신호</b>.${run}${step} 월말 ${mdw(c.last)}까지 따라가요.`;
}

function _monthlyHtml({ cal, mCard, mNow: r, mPrev = null, monthly, ratio, label = '', statsNote = '', today = '' }) {
  const lv = mCard?.levels ?? null;
  const A = cal.type === 'A';
  const sym = esc(mCard?.symbol ?? 'SPY');
  const tags = [
    `<span class="sc-tag">유형 ${cal.type}: VIX 만기 ${A ? '만기 주 안' : '만기 다음 주'}</span>`,
    cal.triple ? '<span class="sc-tag warn">FOMC가 만기 주에 겹침 (거친 주)</span>' : '',
    cal.fomcAfter ? `<span class="sc-tag warn">만기 뒤 FOMC ${md(cal.fomcAfter)} (반등 약함)</span>` : '',
    cal.quarterEnd ? `<span class="sc-tag">분기말 ${md(cal.last)}: JPM 칼라 새 행사가 확인</span>` : '',
  ].join('');
  const phaseKo = { pre: `만기 주 전 (만기 주는 ${mdw(cal.weekMon)}부터)`, week: '만기 주', opex: '만기일', post: '만기 뒤 ~ 월말', done: '끝남' }[r.phase];
  // 시제: 지난 날짜는 결과로, 다가올 날짜는 전망으로
  const vixPast = today && today > cal.vix;
  const baseText = A
    ? (vixPast
      ? `${mdw(cal.vix)} VIX 만기까지가 바나 지지 구간이었어요. 남은 목·금은 지지가 약한 날이에요 (이 유형 만기 주 상승 43/78).`
      : `수요일 ${mdw(cal.vix)} VIX 만기까지 바나가 지지할 것으로 봐요. 목·금은 지지가 약한 날이에요 (이 유형 만기 주 상승 43/78).`)
    : `만기 주는 바나 지지가 더 뚜렷할 것으로 봐요 (상승 25/41). 만기 다음 날부터 ${mdw(cal.vix)} VIX 만기까지는 약세창이고, 그 뒤 바나·참이 다시 쌓일 것으로 봐요.`;
  const altText = A
    ? `하락 신호가 나오면 만기 종가 ${mdw(cal.opex)}에 사서 월말 ${mdw(cal.last)}까지 반등을 볼 거예요 (만기 주 하락 뒤 반등 28/35, 1% 넘게 빠지면 15/17, 평균 +2.91%). 만기 뒤 3거래일 안에 VIX가 만기일 종가 아래로 안 내려오면 반등을 접어요.`
    : `하락 신호가 나와도 만기 종가에는 사지 않을 거예요 (반등 8/16, 평균 0%${cal.fomcAfter ? ', 만기 뒤 FOMC면 3/8' : ''}). ${mdw(cal.vix)} VIX 만기 뒤 VIX가 빠지는 걸 확인하고 들어가요.`;
  const sig = r.score.weekRet == null ? (r.phase === 'pre' ? '만기 주가 시작되면 판정해요' : '종가가 아직 없어요')
    : `만기 주 ${sym} ${pct(r.score.weekRet)} · VIX ${pts(r.score.vixChg)} (기준 ${mdw(cal.refDay)} 종가) → ${r.decline ? `<b>하락 신호${r.byFlip && !r.byPrice ? ' (플립 중립대 아래)' : ''}</b>${r.strong ? ' · 반등 강' : ''}` : '하락 신호 없음'}`;
  const prevLine = mPrev ? _prevMonthLine(mPrev, sym) : '';
  const past = monthly.filter(x => x.score && x.date !== cal.weekMon).slice(0, 6);
  return `
  <div class="sc-scen-title">${esc(label)}월말 · ${esc(cal.month)} (만기 ${mdw(cal.opex)}, VIX 만기 ${mdw(cal.vix)}, 월말 ${mdw(cal.last)})</div>
  <div class="sc-meta">${tags}</div>
  ${statsNote ? `<div class="sc-meta">${esc(statsNote)}</div>` : ''}
  <div class="sc-meta">지금: ${esc(phaseKo)}${lv ? ` · 위 콜월 ${_px(lv.callWall, ratio)} · 아래 풋 OI 피크 ${_px(lv.putPeak, ratio)} · 플립 ${_px(lv.flip, ratio)} (${mdw(mCard.fixedDay)} 기준)` : ''}</div>
  <div class="sc-scen${r.scen === 'base' ? ' sc-on' : ''}"><div class="sc-lab">기본 · 하락 신호가 없으면 만기 주는 바나 지지</div>${baseText}</div>
  <div class="sc-scen${r.scen === 'alt' ? ' sc-on' : ''}"><div class="sc-lab">대체 · 하락 신호: 만기 주 종가가 전주 금요일보다 1% 넘게 낮고 VIX 상승 (또는 플립 중립대 아래)</div>${altText}</div>
  <div class="sc-track">${sig}</div>
  ${prevLine ? `<div class="sc-track">${prevLine}</div>` : ''}
  ${past.length ? `<div class="sc-log"><div class="sc-lab">지난 달 채점</div><div class="jd-table-wrap"><table class="data-table sc-table"><thead><tr><th>달</th><th>유형</th><th>만기 주</th><th>신호</th><th>만기→월말</th><th>첫 3일</th></tr></thead><tbody>
    ${past.map(x => `<tr><td>${esc(x.card?.cal?.month ?? x.date.slice(0, 7))}</td><td>${esc(x.card?.cal?.type ?? '—')}</td><td>${pct(x.score.weekRet, 1)}</td><td>${x.score.decline ? '하락' : '지지'}</td><td>${pct(x.score.opexToEnd, 1)}</td><td>${pct(x.score.first3, 1)}</td></tr>`).join('')}
  </tbody></table></div></div>` : ''}
  <details class="sc-rules"><summary>근거</summary>
    <div>· 2017-01~2026-11 월물 만기 119번, S&amp;P 500(FRED)과 VIX 종가. 만기 주 = 전주 금요일 종가 → 만기 전날 목요일 종가.</div>
    <div>· 만기 주가 −2% 넘게 빠진 달은 13/15 반등(평균 +3.39%), 만기 주 VIX +2pt 이상이면 반등 평균 +2.40%.</div>
    <div>· VIX 만기일은 CBOE 규칙(다음 달 월물 만기 30일 전 수요일, 휴장이면 전 거래일)으로 계산합니다.</div>
  </details>`;
}
