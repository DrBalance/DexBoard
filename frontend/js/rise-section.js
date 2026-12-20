// ============================================
// rise-section.js — 판단 탭 '7. 이번 주 상승 후보'
//   매주 토요일 GitHub Actions(backtest-export.yml → scripts/backtest/weekly-signals.mjs)가
//   금요일 종가로 계산해 backtest-data 브랜치에 올리는 주간 신호 누적 기록(weekly-history.csv)을 읽는다.
//   상승 쪽 두 원칙만 보여 준다 (2026-12-20 원장님 결정, 9/25~11/13 검증에서 앞선 두 신호)
//     N   음감마 급등 추종: GEX 순비율 < 0, 플립 아래, 그 주 +1σ 이상 상승
//     R4  플립 회복: 지난주 플립 아래 → 이번 주 플립 위 (이벤트·|순비율| < 15% 거름)
//   채점은 같은 파일의 1주·4주 뒤 수익(전 종목 평균 대비, 방향 반영)을 그대로 쓴다.
// ============================================
export const RISE_URL = 'https://raw.githubusercontent.com/DrBalance/DexBoard/backtest-data/latest/weekly-history.csv';
export const RISE_RULES = {
  N: { name: '음감마 급등 추종', why: '음감마·플립 아래에서 그 주 1σ 넘게 오름 (딜러가 오르는 쪽으로 따라 삼)' },
  R4: { name: '플립 회복', why: '지난주 플립 아래였다가 이번 주 플립 위로 올라옴' },
};
const TTL_MS = 30 * 60 * 1000;

export function parseCsv(text) {
  const lines = String(text ?? '').trim().split('\n').filter(Boolean);
  if (lines.length < 2) return [];
  const keys = lines[0].split(',');
  const num = new Set(['close', 'week_move_sigma', 'gex_norm', 'flip', 'call_wall', 'ret1w', 'ex1w', 'ret4w', 'ex4w']);
  return lines.slice(1).map(l => {
    const v = l.split(','); const o = {};
    keys.forEach((k, i) => { const x = v[i] ?? ''; o[k] = num.has(k) ? (x === '' ? null : +x) : x; });
    return o;
  });
}

// 가장 최근 주의 상승 후보 (원칙별, 주간 움직임 큰 순)
export function latestCandidates(rows, rules = Object.keys(RISE_RULES)) {
  const week = (rows ?? []).reduce((a, r) => (r.week > a ? r.week : a), '');
  const list = (rows ?? []).filter(r => r.week === week && rules.includes(r.rule) && r.dir === 'long')
    .sort((a, b) => a.rule.localeCompare(b.rule) || (b.week_move_sigma ?? 0) - (a.week_move_sigma ?? 0));
  const prev = [...new Set((rows ?? []).map(r => r.week))].filter(w => w < week).sort().pop() ?? null;
  const prevGap = !!(prev && (Date.parse(week) - Date.parse(prev)) > 8 * 864e5);   // 지난주 기록이 비면 플립 회복은 못 잡는다
  return { week: week || null, list, prevGap };
}

// 원칙별 누적 채점 (채점 끝난 것만)
export function ruleStats(rows, rules = Object.keys(RISE_RULES)) {
  const out = {};
  for (const rule of rules) {
    const r = (rows ?? []).filter(x => x.rule === rule);
    const s = {};
    for (const h of [1, 4]) {
      const done = r.filter(x => x[`ex${h}w`] != null);
      const weeks = new Map();
      for (const x of done) (weeks.get(x.week) ?? weeks.set(x.week, []).get(x.week)).push(x[`ex${h}w`]);
      const wm = [...weeks.values()].map(a => a.reduce((p, q) => p + q, 0) / a.length);
      s[h] = {
        n: done.length,
        avg: done.length ? done.reduce((a, x) => a + x[`ex${h}w`], 0) / done.length : null,
        hit: done.length ? done.filter(x => x[`ex${h}w`] > 0).length / done.length : null,
        weeks: wm.length, weeksUp: wm.filter(v => v > 0).length,
      };
    }
    out[rule] = s;
  }
  return out;
}

// ─── 화면 ────────────────────────────────────────────────────────
let _cache = null;   // { at, rows }
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const md = d => d ? `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}` : '—';
const pct = (x, d = 1) => x == null ? '—' : `${x >= 0 ? '+' : ''}${Number(x).toFixed(d)}%`;

// ctx: { spotOf(sym) → 지금 가격 | null, onPick(sym) }
export async function fillRiseSection(el, ctx = {}) {
  if (!el) return;
  if (!_cache || Date.now() - _cache.at > TTL_MS) {
    el.innerHTML = `<div class="jd-status">이번 주 상승 후보 불러오는 중…</div>`;
    let rows = null;
    try {
      const r = await fetch(RISE_URL, { cache: 'no-cache' });
      if (r.ok) rows = parseCsv(await r.text());
    } catch (_) { /* 아래에서 안내 */ }
    if (!rows) { el.innerHTML = `<section class="jd-card"><div class="jd-card-title">7. 이번 주 상승 후보</div><div class="jd-status jd-err">주간 신호 기록을 불러오지 못했습니다.</div></section>`; return; }
    _cache = { at: Date.now(), rows };
  }
  el.innerHTML = _html(_cache.rows, ctx);
  if (ctx.onPick) el.querySelectorAll('[data-sym]').forEach(r => r.addEventListener('click', () => ctx.onPick(r.dataset.sym)));
}

function _html(rows, ctx) {
  const { week, list, prevGap } = latestCandidates(rows);
  const st = ruleStats(rows);
  const body = list.length ? `<div class="jd-table-wrap"><table class="data-table jd-table">
    <thead><tr><th>종목</th><th>원칙</th><th>그 주 움직임</th><th>GEX 순비율</th><th>${md(week)} 종가</th><th>지금</th><th>플립</th><th>콜월</th></tr></thead>
    <tbody>${list.map(r => {
      const now = ctx.spotOf?.(r.symbol) ?? null;
      const chg = now && r.close ? (now / r.close - 1) * 100 : null;
      return `<tr class="jd-row" data-sym="${esc(r.symbol)}">
        <td><b>${esc(r.symbol)}</b></td>
        <td>${esc(RISE_RULES[r.rule]?.name ?? r.rule)}</td>
        <td class="up">+${(r.week_move_sigma ?? 0).toFixed(1)}σ</td>
        <td class="${(r.gex_norm ?? 0) >= 0 ? 'up' : 'down'}">${r.gex_norm != null ? Math.round(r.gex_norm * 100) + '%' : '—'}</td>
        <td>${r.close ?? '—'}</td>
        <td>${now ? `${now} <span class="${chg >= 0 ? 'up' : 'down'}">${pct(chg)}</span>` : '—'}</td>
        <td>${r.flip ?? '—'}</td>
        <td>${r.call_wall ?? '—'}</td>
      </tr>`; }).join('')}</tbody></table></div>`
    : `<div class="jd-status">${week ? `${md(week)} 주에는 두 원칙에 맞는 종목이 없습니다.` : '아직 주간 신호가 없습니다.'}</div>`;
  const statRow = (rule) => {
    const s = st[rule], a = s[1], b = s[4];
    const cell = x => x.n ? `${pct(x.avg)} · 적중 ${Math.round(x.hit * 100)}% <span class="jd-muted">(${x.n}건, 주별 ${x.weeksUp}/${x.weeks} 양수)</span>` : '채점 전';
    return `<tr><td>${esc(RISE_RULES[rule].name)}</td><td>${cell(a)}</td><td>${cell(b)}</td></tr>`;
  };
  return `
  <section class="jd-card">
    <div class="jd-card-title">7. 이번 주 상승 후보 <span class="jd-muted">(${week ? `${md(week)} 금요일 종가 기준` : '—'}, ${list.length}개)</span></div>
    ${body}
    ${prevGap ? `<div class="jd-hint">지난주 옵션 기록이 비어 있어 이번 주는 플립 회복을 계산하지 못했습니다.</div>` : ''}
    <div class="sc-log" style="margin-top:8px"><div class="jd-hint"><b>지난 성적</b> (전 종목 평균 대비, 그 주 금요일 종가에서)</div><div class="jd-table-wrap"><table class="data-table jd-table">
      <thead><tr><th>원칙</th><th>1주 뒤</th><th>4주 뒤</th></tr></thead>
      <tbody>${Object.keys(RISE_RULES).map(statRow).join('')}</tbody>
    </table></div></div>
    <details class="jd-rest"><summary>기준</summary>
      ${Object.entries(RISE_RULES).map(([k, v]) => `<div class="jd-hint">· ${esc(v.name)}: ${esc(v.why)}.</div>`).join('')}
      <div class="jd-hint">· 매주 토요일 오전(한국 시간)에 금요일 종가와 그날 옵션 기록으로 다시 계산해 올립니다. 1σ는 종목의 하루 1σ × √5입니다.</div>
      <div class="jd-hint">· 성적은 9월 말부터 쌓인 몇 주치라 크기보다 방향을 참고하세요. 4주 수익은 매주 겹쳐서 잽니다.</div>
    </details>
  </section>`;
}
