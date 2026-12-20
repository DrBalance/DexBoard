// ============================================
// gap-section.js — 판단 탭 '6. VIX 갭 스캔' (기존 '5. 종목 스캔' 옆에 나란히)
//   계산은 iv-gap-engine.js. 데이터: /api/v2/iv-daily (종목별 하루 IV 요약 + VIX 종가)
//   주간 채점: 그 주 처음 본 거래일에 두 스캔의 후보를 고정(scenario_log scan:gap · scan:strategy),
//   5거래일 뒤 종가로 채점해 나란히 비교한다 (2026-12-20 원장님 결정: 몇 주 같이 돌려 보고 정한다)
// ============================================
import { CF_API } from './config.js';
import { gapScan, scorePicks, marketSide, GAP } from './iv-gap-engine.js';
import { saveScenarioLog, getScenarioJson } from './scenario-section.js';
import { weekStart, isTradingDay } from './scenario-engine.js';

const TTL_MS = 10 * 60 * 1000;
const PICKS_N = 10;
const STRAT_DIR = { range: 'range', trend: 'down', rebound: 'up', wait: null };
const DIR_KO = { up: '상승 예상', down: '하락 예상', range: '박스 예상' };

let _cache = null;        // { at, iv }
let _logs = null;         // { at, gap: [], strategy: [] }
let _fixedWeek = null;

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pct = (x, d = 1) => x == null ? '—' : `${x >= 0 ? '+' : ''}${(x * 100).toFixed(d)}%`;
const md = d => d ? `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}` : '—';
const todayEt = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });

// judge.js가 그린 뒤 부른다. ctx: { indexGex, ivChg5d, ivLabel, closes, fitList(strategyKey), strategyKey, indexSyms }
export async function fillGapSection(el, ctx) {
  if (!el) return;
  if (_cache && Date.now() - _cache.at < TTL_MS) { _paint(el, ctx); return; }
  el.innerHTML = `<div class="jd-status">VIX 갭 스캔 불러오는 중…</div>`;
  const iv = await getScenarioJson(`${CF_API}/api/v2/iv-daily?days=70`);
  if (!iv) { el.innerHTML = `<div class="jd-status jd-err">IV 기록을 불러오지 못했습니다.</div>`; return; }
  _cache = { at: Date.now(), iv };
  _paint(el, ctx);
}

async function _paint(el, ctx) {
  const side = marketSide(ctx.indexGex, ctx.ivChg5d);
  const res = gapScan({ ivItems: _cache.iv.items, vix: _cache.iv.vix, closes: ctx.closes, side, skip: ctx.indexSyms ?? [] });
  el.innerHTML = _html(res, side, ctx, null);
  _bind(el, ctx);
  // 주간 고정·채점은 그린 뒤 (화면을 막지 않게)
  try {
    const score = await _weekly(res, side, ctx);
    if (el.isConnected) { el.innerHTML = _html(res, side, ctx, score); _bind(el, ctx); }
  } catch (e) { console.warn('[gap] 주간 채점 실패', e); }
}

function _bind(el, ctx) {
  if (!ctx.onPick) return;
  el.querySelectorAll('[data-sym]').forEach(r => r.addEventListener('click', () => ctx.onPick(r.dataset.sym)));
}

function _lastClose(closes, sym) {
  const arr = closes?.[sym] ?? [];
  return arr.length ? arr[arr.length - 1] : null;
}

async function _weekly(res, side, ctx) {
  const today = todayEt();
  if (!_logs || Date.now() - _logs.at > TTL_MS) {
    const [g, s] = await Promise.all([
      getScenarioJson(`${CF_API}/api/scenario-log?kind=scan:gap&limit=8`),
      getScenarioJson(`${CF_API}/api/scenario-log?kind=scan:strategy&limit=8`),
    ]);
    _logs = { at: Date.now(), gap: g?.items ?? [], strategy: s?.items ?? [] };
  }
  // 이번 주 고정 (거래일에 처음 본 때)
  if (isTradingDay(today)) {
    const wk = weekStart(today);
    if (_fixedWeek !== wk) {
      _fixedWeek = wk;
      const gapPicks = res.rows.filter(r => r.expect && !r.event).slice(0, PICKS_N)
        .map(r => ({ symbol: r.symbol, dir: r.expect, z: +r.z.toFixed(2), ...(_lastClose(ctx.closes, r.symbol) ?? {}) }))
        .filter(p => p.date);
      const sdir = STRAT_DIR[ctx.strategyKey] ?? null;
      const stratPicks = sdir ? (ctx.fitList ?? []).slice(0, PICKS_N).map(m => ({
        symbol: m.symbol, dir: sdir, sigma5: m.atmIv ? +(m.atmIv * Math.sqrt(5 / 252)).toFixed(4) : null,
        ...(_lastClose(ctx.closes, m.symbol) ?? {}),
      })).filter(p => p.date) : [];
      const card = (picks, extra) => ({ fixedDay: today, side, picks, ...extra });
      for (const [kind, picks, extra] of [['scan:gap', gapPicks, {}], ['scan:strategy', stratPicks, { strategy: ctx.strategyLabel ?? ctx.strategyKey }]]) {
        if (_logs[kind === 'scan:gap' ? 'gap' : 'strategy'].some(x => x.date === wk)) continue;
        if (kind === 'scan:gap' && !res.readyCount) continue;   // 기록이 모자라 아직 판정 못 함 → 고정 안 함
        const r = await saveScenarioLog({ date: wk, kind, fix: true, card: card(picks, extra) });
        if (r?.ok) _logs[kind === 'scan:gap' ? 'gap' : 'strategy'].unshift({ date: wk, kind, card: card(picks, extra) });
      }
    }
  }
  // 채점 (끝난 주만 저장)
  const weeks = new Map();
  for (const [key, kind] of [['gap', 'scan:gap'], ['strategy', 'scan:strategy']]) {
    for (const it of _logs[key]) {
      let sc = it.score ?? null;
      if (!sc?.complete && it.card?.picks) {
        sc = scorePicks(it.card.picks, ctx.closes);
        if (sc.complete) { it.score = _slim(sc); saveScenarioLog({ date: it.date, kind, card: it.card, score: it.score }); }
      }
      const w = weeks.get(it.date) ?? { date: it.date };
      w[key] = { n: it.card?.picks?.length ?? 0, side: it.card?.side ?? null, strategy: it.card?.strategy ?? null, sc };
      weeks.set(it.date, w);
    }
  }
  return [...weeks.values()].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 6);
}

const _slim = sc => ({ complete: sc.complete, hitRate: sc.hitRate, hits: sc.hits, scored: sc.scored, avgEdge: sc.avgEdge, done: sc.done, total: sc.total });

function _html(res, side, ctx, weeks) {
  const sideKo = side === 'up' ? '상승장 (지수 양감마 + IV 하락)' : side === 'down' ? '하락장 (지수 음감마 + IV 상승)' : '애매 (지수 감마와 IV 방향이 엇갈림 → 방향 없이 갭만)';
  const rows = res.rows.slice(0, 20);
  const nr = res.notReady;
  const most = nr.length ? Math.max(...nr.map(x => x.pairs)) : null;
  const need = GAP.estMin + GAP.winMin;
  const ok = b => b == null ? '—' : b ? '✓' : '✗';
  return `
  <section class="jd-card">
    <div class="jd-card-title">6. VIX 갭 스캔 — VIX와 따로 움직인 종목 <span class="jd-muted">(후보 ${res.rows.length}개${rows.length < res.rows.length ? `, 상위 ${rows.length}` : ''})</span></div>
    <div class="jd-hint">지금 국면: <b>${esc(sideKo)}</b> · IV 방향 ${esc(ctx.ivLabel ?? 'IV')} 5일 ${pct(ctx.ivChg5d)}</div>
    ${rows.length ? `<div class="jd-table-wrap"><table class="data-table jd-table">
      <thead><tr><th>종목</th><th>갭</th><th>30일 IV 5일</th><th>VIX로 기대한 변화</th><th>판단</th><th>주가 확인</th><th>스큐 확인</th><th>쌓인 날</th></tr></thead>
      <tbody>${rows.map(r => `<tr class="jd-row" data-sym="${esc(r.symbol)}">
        <td><b>${esc(r.symbol)}</b>${r.event ? ' <span class="jd-badge jd-badge-warn">이벤트?</span>' : ''}</td>
        <td class="${r.z > 0 ? 'up' : 'down'}">${r.z > 0 ? '위로' : '아래로'} ${Math.abs(r.z).toFixed(1)}배</td>
        <td>${r.ivChg >= 0 ? '+' : ''}${r.ivChg.toFixed(1)}pt</td>
        <td>${(r.beta * r.vixChg) >= 0 ? '+' : ''}${(r.beta * r.vixChg).toFixed(1)}pt (민감도 ${r.beta.toFixed(2)})</td>
        <td class="${r.expect === 'up' ? 'up' : r.expect === 'down' ? 'down' : ''}">${r.expect ? `<b>${DIR_KO[r.expect]}</b> ${r.confirms}/2` : '방향 없음'}</td>
        <td>${ok(r.c1)}${r.rs ? ` ${pct(r.rs.rs)}` : ''}</td>
        <td>${ok(r.c2)}${r.skewChg != null ? ` ${r.skewChg >= 0 ? '콜' : '풋'} 쪽` : ''}</td>
        <td>${r.days}일</td>
      </tr>`).join('')}</tbody></table></div>`
    : `<div class="jd-status">${res.rows.length === 0 && nr.length ? '아직 기록이 모자라 후보를 고를 수 없습니다.' : '갭이 기준(2배)을 넘는 종목이 없습니다.'}</div>`}
    ${nr.length ? `<div class="jd-hint">아직 판정하지 못한 종목 ${nr.length}개: 같은 공급자 기준 하루 변화가 ${need}개 이상 필요한데, 가장 많이 쌓인 종목이 ${most}개입니다. 옵션 데이터 공급자를 ${md(GAP.providerSwitch)}에 바꿔서 그날을 넘는 변화는 쓰지 않습니다.</div>` : ''}
    ${_weeksHtml(weeks)}
    <details class="jd-rest"><summary>기준</summary>
      <div class="jd-hint">· 갭: 지난 ${GAP.estN}거래일 동안 종목 30일 IV 하루 변화가 VIX 하루 변화를 얼마나 따라갔는지(민감도) 재고, 최근 ${GAP.winN}거래일 IV 변화가 그 기대에서 평소 흔들림의 ${GAP.zMin}배 넘게 벗어나면 후보입니다.</div>
      <div class="jd-hint">· 판단: 상승장에서 위로 갭이면 상승, 아래로 갭이면 하락 예상. 하락장에서 아래로 갭이면 상승, 위로 갭이면 하락 예상. 애매하면 방향을 붙이지 않습니다.</div>
      <div class="jd-hint">· 주가 확인: 최근 ${GAP.winN}일 수익률이 베타 감안 SPY보다 ${Math.round(GAP.rsMin * 100)}% 넘게 예상 방향. 스큐 확인: 상승 예상이면 콜 쪽, 하락 예상이면 풋 쪽으로 움직임.</div>
      <div class="jd-hint">· 이벤트?: 가장 가까운 만기(${GAP.eventMaxDte}일 안) IV가 30일 IV보다 ${Math.round((GAP.eventRatio - 1) * 100)}% 넘게 높음. 실적 같은 일정 때문일 수 있어 주간 채점에서 뺍니다.</div>
      <div class="jd-hint">· 모든 숫자는 잠정치입니다. 몇 주 동안 기존 종목 스캔과 나란히 채점해 보고 정합니다.</div>
    </details>
  </section>`;
}

function _weeksHtml(weeks) {
  if (weeks == null) return '<div class="jd-hint">주간 채점 불러오는 중…</div>';
  if (!weeks.length) return '<div class="jd-hint">주간 채점: 거래일에 이 화면을 처음 열면 그 주 후보(각 스캔 상위 10개)를 고정하고, 5거래일 뒤 종가로 채점합니다.</div>';
  const cell = x => {
    if (!x) return '—';
    if (!x.n) return '후보 없음';
    const sc = x.sc;
    if (!sc?.complete) return `${x.n}개 진행 중`;
    return `${sc.hitRate != null ? `${Math.round(sc.hitRate * 100)}% (${sc.hits}/${sc.scored})` : '—'}${sc.avgEdge != null ? ` · 초과 ${pct(sc.avgEdge)}` : ''}`;
  };
  return `<div class="sc-log" style="margin-top:8px"><div class="jd-hint"><b>주간 채점</b> (고정한 날 종가 → 5거래일 뒤, SPY 대비)</div><div class="jd-table-wrap"><table class="data-table jd-table">
    <thead><tr><th>주</th><th>VIX 갭 스캔</th><th>기존 종목 스캔</th></tr></thead>
    <tbody>${weeks.map(w => `<tr><td>${md(w.date)}</td><td>${cell(w.gap)}</td><td>${cell(w.strategy)}${w.strategy?.strategy ? ` <span class="jd-muted">${esc(w.strategy.strategy)}</span>` : ''}</td></tr>`).join('')}</tbody>
  </table></div></div>`;
}
