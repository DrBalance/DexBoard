// ============================================
// gamma-section.js — 마켓 탭 '감마 분석 (SPX)' 섹션
//
// 판단 탭 지수(SPX 옵션을 SPY 단위로 바꿔 SPY와 합친 SPX+SPY)를 SPX 가격으로 보여 준다.
//   1. 카드: 감마 양/음, IV 30일, 실현변동성 21일·1년, IV − 실현
//   2. 감마 텀스트럭처: 0~60일 만기 전부 (만기가 지난 뒤 남는 감마는 전체 만기가 있어야 맞다)
//   3. 행사가별 감마: 마켓 탭 만기 선택(Apply)을 따른다
//   4. 가격별 GEX와 플립
// 데이터는 판단 탭과 같다 (loadMarketContext: 하루 한 번 수집한 SPY·SPX 체인).
// 계산은 judge-engine.js, 텀스트럭처·가격별 GEX 그림은 judge.js와 같은 것을 쓴다.
// 가격(현재가·행사가·플립·벽)만 SPX 단위로 바꾸고(× ratio), GEX 금액은 그대로 둔다.
// ============================================
import { analyze, buildLegs, strikeGamma, COMBO_SYMBOL } from './judge-engine.js';
import { loadMarketContext, renderTermBlock, renderProfileBlock, stackLabels, textWidth } from './tabs/judge.js';
import { fetchLongCloses } from './long-closes.js';
export { stackLabels };

const STRIKE_RANGE = 0.05;   // 행사가별 감마: 현재가 ±5%

// 섹션 하나의 상태. 마켓 탭(지수)은 'mk', 조회 탭(종목)은 'lk' 인스턴스를 쓴다
function _newState(prefix, kind = 'index') {
  return { prefix, kind, el: null, mk: null, m: null, ratio: 1, unit: 'SPX', sel: null, loading: false, w: 0,
    strikeRows: [], dataNote: '' };
}
const _mkState = _newState('mk');
const _states = new Set([_mkState]);

// 차트를 섹션의 실제 폭으로 그린다 (SVG 좌표 1 = 1px). 고정 viewBox를 늘리면 넓은 화면에서 글씨가 커진다
function _width(st) {
  const w = Math.round((st.el?.clientWidth ?? 0) - 32);   // 좌우 패딩 16px씩
  return w > 200 ? w : 760;
}
let _resizeTimer = null;
if (typeof window !== 'undefined') {
  window.addEventListener('resize', () => {
    clearTimeout(_resizeTimer);
    _resizeTimer = setTimeout(() => {
      for (const st of _states) if (st.m && st.el?.clientWidth && Math.abs(_width(st) - st.w) > 24) _render(st);
    }, 200);
  });
}

export function initGammaSection(el) {
  const st = _mkState;
  st.el = el;
  if (!st.el) return;
  st.el.innerHTML = `<div class="loading"><div class="spinner"></div>Loading…</div>`;
  _bindPick(st);
  _load(st);
}

export function refreshGammaSection() {
  if (_mkState.el && !_mkState.loading) _load(_mkState);
}

// 마켓 탭 만기 선택이 바뀌면 행사가별 감마만 다시 그린다
export function setGammaExpiries(dates, st = _mkState) {
  st.sel = Array.isArray(dates) ? [...dates] : null;
  const box = st.el?.querySelector(`#${st.prefix}-gamma-strike`);
  if (box && st.m) box.innerHTML = _renderStrike(st);
}

// ── 조회 탭: 종목 하나의 감마 분석 (같은 그림, 종목 가격 단위) ─────
//   t: 판단 엔진 모양 ticker (toJudgeTicker), ctxBase: loadMarketContext().ctxBase,
//   closes: 종가 배열(숫자) | null, dataNote: 데이터 시각 설명, closesLong: 1년치 종가(숫자) | null
const _lkState = _newState('lk', 'stock');
_states.add(_lkState);
export function renderStockGamma(el, t, ctxBase, closes, dataNote = '', closesLong = null) {
  const st = _lkState;
  st.el = el;
  if (!el) return null;
  _bindPick(st);
  try {
    const m = analyze(t, { ...ctxBase, nowMs: Date.now(), closes: closes?.length ? closes : null,
      closesLong: closesLong?.length ? closesLong : null }, { withTerm: true });
    if (!m) throw new Error('감마 분석에 쓸 미결제약정이 부족합니다');
    st.mk = { idxTicker: t, combo: null, comboNote: null, date: null };
    st.m = m; st.ratio = 1; st.unit = t.symbol; st.dataNote = dataNote;
    _render(st);
    return m;
  } catch (e) {
    el.innerHTML = `<div class="jd-status jd-err" style="padding:12px 16px">감마 분석을 그리지 못했습니다: ${_esc(e.message)}</div>`;
    return null;
  }
}
export function setStockGammaExpiries(dates) { setGammaExpiries(dates, _lkState); }

async function _load(st) {
  st.loading = true;
  try {
    const [mk, spyLong] = await Promise.all([loadMarketContext(), fetchLongCloses('SPY')]);
    const t = mk?.idxTicker;
    if (!t) throw new Error('지수 옵션 데이터가 없습니다');
    const m = analyze(t, { ...mk.ctxBase, nowMs: Date.now(), closes: mk.idxCloses?.length ? mk.idxCloses : null,
      closesLong: spyLong?.length ? spyLong : null }, { withTerm: true });
    if (!m) throw new Error('지수 분석에 쓸 미결제약정이 부족합니다');
    st.mk = mk; st.m = m;
    const isCombo = t.symbol === COMBO_SYMBOL && mk.combo?.ratio > 0;
    st.ratio = isCombo ? mk.combo.ratio : 1;
    st.unit = isCombo ? 'SPX' : 'SPY';
    _render(st);
  } catch (e) {
    console.warn('[gamma] 불러오기 실패', e);
    if (st.el) st.el.innerHTML = `<div class="jd-status jd-err" style="padding:12px 16px">감마 분석을 불러오지 못했습니다: ${_esc(e.message)}</div>`;
  } finally {
    st.loading = false;
  }
}

// 가격 필드만 SPX 단위로 바꾼 사본 (GEX·비율은 그대로)
export function toPriceUnits(m, k) {
  if (!m || !(k > 0) || k === 1) return m;
  const px = v => (v == null ? v : v * k);
  return {
    ...m,
    spot: px(m.spot), flip: px(m.flip), callWall: px(m.callWall), putPeak: px(m.putPeak),
    term: (m.term ?? []).map(r => ({ ...r, flipAfter: px(r.flipAfter) })),
    profile: (m.profile ?? []).map(p => ({ ...p, price: px(p.price) })),
  };
}

function _render(st) {
  if (!st.el || !st.m) return;
  const m = st.m, v = toPriceUnits(m, st.ratio);
  st.w = _width(st);
  const combo = st.mk.combo;
  const stock = st.kind === 'stock';
  const gexPos = m.gex >= 0;
  const notes = [
    !stock && st.unit !== 'SPX' ? (st.mk.comboNote ?? 'SPX 데이터가 없어 SPY로 봤습니다.') : null,
    !m.rv ? '종가를 못 받아 실현변동성은 비웠습니다.' : null,
  ].filter(Boolean);

  st.el.innerHTML = `
  <div style="padding:10px 16px 14px">
    <div style="font-size:12px;color:var(--text3);margin-bottom:8px">
      ${_esc(st.unit)} ${_px(v.spot)} · 플립 ${v.flip ? _px(v.flip) : (m.flipSide === 'allPositive' ? '±12% 안 전부 양감마' : m.flipSide === 'allNegative' ? '±12% 안 전부 음감마' : '—')}
      · 콜월 ${_px(v.callWall)} · 풋 OI 피크 ${_px(v.putPeak)}
      · ${stock ? _esc(st.dataNote || '조회 시점 데이터') : `데이터 ${_esc(combo?.spxDate ?? st.mk.date ?? '—')} (하루 한 번 수집)`}
    </div>
    ${notes.map(n => `<div class="jd-note" style="margin-bottom:8px">${_esc(n)}</div>`).join('')}

    <div class="metrics" style="margin-bottom:10px">
      <div class="metric">
        <div class="metric-label">감마</div>
        <div class="metric-value ${gexPos ? 'up' : 'down'}">${gexPos ? '양감마' : '음감마'}</div>
        <div class="metric-sub">GEX ${_m$(m.gex)} · ${gexPos ? '움직임을 누름' : '움직임을 키움'}</div>
      </div>
      <div class="metric">
        <div class="metric-label">IV 30일</div>
        <div class="metric-value">${m.atmIv != null ? (m.atmIv * 100).toFixed(1) + '%' : '—'}</div>
        <div class="metric-sub">만기 보간 ATM IV</div>
      </div>
      <div class="metric">
        <div class="metric-label">실현변동성 21일 · 1년</div>
        <div class="metric-value">${_pct1(m.rv)} <span style="font-size:0.7em;color:var(--text2)">· ${_pct1(m.rv1y)}</span></div>
        <div class="metric-sub">${stock ? _esc(st.unit) : 'SPY'} 종가 기준${m.rv1y == null ? ' · 1년치 종가 없음' : ''}</div>
      </div>
      <div class="metric">
        <div class="metric-label">IV − 실현 (21일)</div>
        <div class="metric-value ${m.ivMinusRv == null ? '' : m.ivMinusRv >= 0 ? 'up' : 'down'}">${_pt(m.ivMinusRv)}</div>
        <div class="metric-sub">${m.ivMinusRv == null ? '—' : m.ivMinusRv >= 0 ? 'IV가 실제 움직임보다 비쌈' : 'IV가 실제 움직임보다 쌈'}${m.ivMinusRv1y != null ? ` · 1년 기준 ${_pt(m.ivMinusRv1y)}` : ''}</div>
      </div>
    </div>

    <div class="jd-sub-title" style="font-weight:600;margin:6px 0">감마 텀스트럭처 (${stock ? "조회한 만기 전부, 120일까지" : "0~60일 만기 전부"})</div>
    ${renderTermBlock(v, { width: st.w })}

    <div class="jd-sub-title" style="font-weight:600;margin:14px 0 6px">행사가별 감마</div>
    <div id="${st.prefix}-gamma-strike">${_renderStrike(st)}</div>

    <div class="jd-sub-title" style="font-weight:600;margin:14px 0 6px">가격별 GEX와 플립</div>
    ${renderProfileBlock(v, { width: st.w })}

    <div class="jd-hint">
      ${st.unit === 'SPX' ? `SPX 옵션을 SPY 단위로 바꿔 SPY 옵션과 합친 뒤(미결제약정의 약 ${Math.round((combo?.spxOiShare ?? 0) * 100)}%가 SPX), 가격만 SPX로 다시 바꿔 보여 줍니다(SPX ÷ SPY = ${st.ratio.toFixed(2)}). 판단 탭 지수 국면과 같은 숫자입니다.` : ''}
      GEX는 현재가 1% 움직임당 딜러 델타 변화($), 딜러는 콜 롱·풋 숏으로 가정합니다.
    </div>
  </div>`;
}

// ── 행사가별 감마 막대 ─────────────────────────────────────────

// 순감마 숫자 라벨 고르기 (좁은 화면에서 겹치지 않게)
//   |순감마|가 큰 행사가부터 놓고, 같은 쪽(양수=막대 위, 음수=막대 아래)에 이미 놓은 라벨과
//   가로로 겹치면 뺀다. 아주 작은 값(minAbs 미만)은 처음부터 뺀다.
//   items: [{ x, text, side: 'up'|'down', abs }] → 놓을 것만 돌려줌
export function pickNetLabels(items, { minAbs = 0, pad = 3 } = {}) {
  const placed = { up: [], down: [] }, out = [];
  for (const it of [...items].filter(i => i.abs > 0 && i.abs >= minAbs).sort((a, b) => b.abs - a.abs)) {
    const half = textWidth(it.text) / 2 + pad;
    const lo = it.x - half, hi = it.x + half;
    if (placed[it.side].some(p => lo < p.hi && hi > p.lo)) continue;
    placed[it.side].push({ lo, hi });
    out.push(it);
  }
  return out;
}

function _renderStrike(st) {
  const m = st.m, k = st.ratio;
  const t = st.mk.idxTicker;
  const have = new Set((t.expiries ?? []).map(e => e.expiry_date));
  const chosen = st.sel ? st.sel.filter(d => have.has(d)) : null;
  const sel = chosen ? new Set(chosen) : null;
  const legs = buildLegs(t.expiries, Date.now());
  const S = m.spot;
  const rows = strikeGamma(S, legs, { expiries: sel })
    .filter(r => Math.abs(r.strike - S) / S <= STRIKE_RANGE && (r.call || r.put));
  st.strikeRows = rows.map(r => ({ ...r, k: r.strike * k }));
  const selText = !st.sel ? `${st.kind === 'stock' ? '만기' : '0~60일 만기'} 전부 (${have.size}개)`
    : `${st.kind === 'stock' ? '조회 탭' : '마켓 탭'}에서 고른 만기 ${st.sel.length}개 중 데이터가 있는 ${chosen.length}개`;
  if (!rows.length) return `<div class="jd-status">${selText}: 현재가 ±${STRIKE_RANGE * 100}% 안에 감마가 없습니다.</div>`;

  const W = st.w || _width(st), H = 250, L = 60, R = 12, Tp = 8, B = 44;
  const xs = rows.map(r => r.strike * k);
  const xmin = Math.min(...xs, S * k * (1 - STRIKE_RANGE)), xmax = Math.max(...xs, S * k * (1 + STRIKE_RANGE));
  const maxAbs = Math.max(1e-9, ...rows.flatMap(r => [Math.abs(r.call), Math.abs(r.put), Math.abs(r.net)]));
  const yTop = maxAbs * 1.16;   // 막대 위·아래 숫자 자리
  const x = vv => L + (W - L - R) * (vv - xmin) / (xmax - xmin || 1);
  const y = vv => Tp + (H - Tp - B) * (1 - (vv + yTop) / (2 * yTop));
  const gaps = xs.slice(1).map((vv, i) => vv - xs[i]).filter(d => d > 0);
  const minGap = gaps.length ? Math.min(...gaps) : (xmax - xmin) / 20;
  const slot = x(xmin + minGap) - x(xmin);   // 행사가 한 칸 폭 (px)
  const bw = Math.max(1.5, Math.min(14, slot * 0.8));
  const bar = (cx, v0, color) => {
    const y0 = y(0), y1 = y(v0);
    return `<rect x="${(cx - bw / 2).toFixed(1)}" y="${Math.min(y0, y1).toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(0.5, Math.abs(y1 - y0)).toFixed(1)}" fill="${color}" opacity="0.55"/>`;
  };
  const bars = rows.map(r => {
    const cx = x(r.strike * k);
    return (r.call ? bar(cx, r.call, 'var(--green)') : '') + (r.put ? bar(cx, r.put, 'var(--red)') : '');
  }).join('');
  const net = rows.map((r, i) => `${i ? 'L' : 'M'}${x(r.strike * k).toFixed(1)},${y(r.net).toFixed(1)}`).join(' ');

  // 순감마 숫자: 양수는 초록 막대 위, 음수는 빨강 막대 아래. 겹치는 작은 값은 생략
  const labels = pickNetLabels(rows.map(r => ({
    x: x(r.strike * k), r, side: r.net >= 0 ? 'up' : 'down', abs: Math.abs(r.net), text: _short(r.net),
  })), { minAbs: maxAbs * 0.04 }).map(({ x: lx, r, side, text }) => side === 'up'
    ? `<text x="${lx.toFixed(1)}" y="${(y(Math.max(r.call, r.net, 0)) - 4).toFixed(1)}" text-anchor="middle" class="jd-ax" fill="var(--green)">${text}</text>`
    : `<text x="${lx.toFixed(1)}" y="${(y(Math.min(r.put, r.net, 0)) + 11).toFixed(1)}" text-anchor="middle" class="jd-ax" fill="var(--red)">${text}</text>`
  ).join('');

  // 누르거나 마우스를 올리면 그 행사가 값을 보여 줄 투명 칸
  const hitW = Math.max(bw, slot);
  const hits = rows.map((r, i) => {
    const cx = x(r.strike * k);
    return `<rect data-sgi="${i}" x="${(cx - hitW / 2).toFixed(1)}" y="${Tp}" width="${hitW.toFixed(1)}" height="${H - Tp - B}" fill="transparent" style="cursor:pointer"><title>${_pickText(st, st.strikeRows[i])}</title></rect>`;
  }).join('');

  const v = toPriceUnits(m, k);
  const marks = [
    { v: v.putPeak, color: 'var(--red)', dash: true, text: `풋 ${_num(v.putPeak)}` },
    { v: v.callWall, color: 'var(--green)', dash: true, text: `콜월 ${_num(v.callWall)}` },
    { v: v.flip, color: 'var(--amber)', dash: true, text: `G ${_num(v.flip)}` },
    { v: v.spot, color: 'var(--text1)', dash: false, text: `현재 ${_num(v.spot)}` },
  ].filter(mk => mk.v != null && mk.v >= xmin && mk.v <= xmax).map(mk => ({ ...mk, x: x(mk.v) }));
  const lineRows = stackLabels(marks);
  const vlines = marks.map((mk, i) =>
    `<line x1="${mk.x.toFixed(1)}" x2="${mk.x.toFixed(1)}" y1="${Tp}" y2="${H - B}" stroke="${mk.color}" ${mk.dash ? 'stroke-dasharray="4 3"' : ''}/>
     <text x="${mk.x.toFixed(1)}" y="${H - B + 13 + lineRows[i] * 12}" text-anchor="middle" class="jd-ax" fill="${mk.color}">${mk.text}</text>`).join('');

  const top = [...rows].sort((a, b) => Math.abs(b.net) - Math.abs(a.net)).slice(0, 3)
    .map(r => `${_num(r.strike * k)} <span class="${r.net >= 0 ? 'up' : 'down'}">${_m$(r.net)}</span>`).join(' · ');

  return `
  <div class="jd-term-summary">${selText} · 순감마가 큰 행사가: ${top}</div>
  <div style="font-size:11px;color:var(--text3);margin-bottom:2px">초록: 콜 몫 · 빨강: 풋 몫 · 보라 선과 숫자: 순감마</div>
  <svg class="jd-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="행사가별 감마">
    <line x1="${L}" x2="${W - R}" y1="${y(0)}" y2="${y(0)}" stroke="var(--border2)"/>
    <text x="${L - 6}" y="${y(maxAbs) + 4}" text-anchor="end" class="jd-ax">${_m$(maxAbs)}</text>
    <text x="${L - 6}" y="${y(0) + 4}" text-anchor="end" class="jd-ax">0</text>
    <text x="${L - 6}" y="${y(-maxAbs) + 4}" text-anchor="end" class="jd-ax">${_m$(-maxAbs)}</text>
    ${bars}
    <path d="${net}" fill="none" stroke="var(--purple)" stroke-width="1.6"/>
    ${vlines}
    ${labels}
    ${hits}
  </svg>
  <div id="${st.prefix}-gamma-pick" style="font-size:12px;color:var(--text2);min-height:16px;margin-top:2px">막대를 누르거나 마우스를 올리면 그 행사가 값이 여기 나옵니다.</div>
  <div class="jd-hint">행사가마다 걸린 GEX(현재가 1% 움직임당)입니다. 양수가 큰 행사가 근처에서는 딜러 헤지가 가격을 붙잡고, 음수가 큰 곳에서는 움직임을 키웁니다. 숫자는 순감마이고, 화면이 좁아 겹치는 작은 값은 생략합니다. ${st.unit === 'SPX' ? `SPX 행사가로 표시했고, SPY와 합치면서 약 ${Math.round(st.ratio)}포인트 간격으로 묶였습니다.` : ''}</div>`;
}

function _pickText(st, r) {
  if (!r) return '';
  return `${st.unit} ${_num(r.k)} · 순감마 ${_m$(r.net)} (콜 ${_m$(r.call)}, 풋 ${_m$(r.put)})`;
}

// 막대 누르기·마우스 올리기 → 아래 한 줄에 값 (섹션에 한 번만 건다)
function _bindPick(st) {
  if (!st.el || st.el._sgBound) return;
  st.el._sgBound = true;
  const show = (e) => {
    const h = e.target?.closest?.('[data-sgi]');
    if (!h) return;
    const out = st.el.querySelector(`#${st.prefix}-gamma-pick`);
    if (out) out.textContent = _pickText(st, st.strikeRows[+h.dataset.sgi]);
  };
  st.el.addEventListener('click', show);
  st.el.addEventListener('mouseover', show);
}

// ── 포맷 ─────────────────────────────────────────────────────────
function _m$(x) {
  if (x == null || !Number.isFinite(x)) return '—';
  const a = Math.abs(x);
  const s = a >= 1000 ? `${(a / 1000).toFixed(2)}B` : a >= 10 ? `${a.toFixed(0)}M` : a >= 1 ? `${a.toFixed(1)}M` : `${a.toFixed(2)}M`;
  return `${x < 0 ? '−' : ''}$${s}`;
}
// 막대 위 숫자용 짧은 형식: +3.5B, −850M
function _short(x) {
  const a = Math.abs(x);
  const t = a >= 1000 ? `${(a / 1000).toFixed(a >= 10000 ? 0 : 1)}B` : a >= 10 ? `${a.toFixed(0)}M` : `${a.toFixed(1)}M`;
  return `${x < 0 ? '−' : '+'}${t}`;
}
function _num(x) { return x == null ? '—' : (x >= 1000 ? Math.round(x).toLocaleString('en-US') : x >= 100 ? x.toFixed(1) : x.toFixed(2)); }
function _px(x) { return x == null ? '—' : _num(x); }
function _pct1(x) { return x == null ? '—' : `${(x * 100).toFixed(1)}%`; }
function _pt(x) { return x == null ? '—' : `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}pt`; }
function _esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
