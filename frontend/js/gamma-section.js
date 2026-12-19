// ============================================
// gamma-section.js — 마켓 탭 '감마 분석 (SPX)' 섹션
//
// 판단 탭 지수(SPX 옵션을 SPY 단위로 바꿔 SPY와 합친 SPX+SPY)를 SPX 가격으로 보여 준다.
//   1. 카드: 감마 양/음, IV 30일, 실현변동성 21일, IV − 실현
//   2. 감마 텀스트럭처: 0~60일 만기 전부 (만기가 지난 뒤 남는 감마는 전체 만기가 있어야 맞다)
//   3. 행사가별 감마: 마켓 탭 만기 선택(Apply)을 따른다
//   4. 가격별 GEX와 플립
// 데이터는 판단 탭과 같다 (loadMarketContext: 하루 한 번 수집한 SPY·SPX 체인).
// 계산은 judge-engine.js, 텀스트럭처·가격별 GEX 그림은 judge.js와 같은 것을 쓴다.
// 가격(현재가·행사가·플립·벽)만 SPX 단위로 바꾸고(× ratio), GEX 금액은 그대로 둔다.
// ============================================
import { analyze, buildLegs, strikeGamma, COMBO_SYMBOL } from './judge-engine.js';
import { loadMarketContext, renderTermBlock, renderProfileBlock } from './tabs/judge.js';

const STRIKE_RANGE = 0.05;   // 행사가별 감마: 현재가 ±5%

let _el = null;
let _mk = null;          // loadMarketContext() 결과
let _m = null;           // 지수 분석 (텀스트럭처 포함, SPY 단위)
let _ratio = 1;          // SPX ÷ SPY (SPX 데이터가 없으면 1)
let _unit = 'SPX';
let _sel = null;         // 마켓 탭에서 반영된 만기 날짜 배열 (null = 전부)
let _loading = false;
let _w = 0;              // 마지막으로 그린 폭 (px)

// 차트를 섹션의 실제 폭으로 그린다 (SVG 좌표 1 = 1px). 고정 viewBox를 늘리면 넓은 화면에서 글씨가 커진다
function _width() {
  const w = Math.round((_el?.clientWidth ?? 0) - 32);   // 좌우 패딩 16px씩
  return w > 200 ? w : 760;
}
let _resizeTimer = null;
if (typeof window !== 'undefined') {
  window.addEventListener('resize', () => {
    clearTimeout(_resizeTimer);
    _resizeTimer = setTimeout(() => {
      if (_m && _el?.clientWidth && Math.abs(_width() - _w) > 24) _render();
    }, 200);
  });
}

export function initGammaSection(el) {
  _el = el;
  if (!_el) return;
  _el.innerHTML = `<div class="loading"><div class="spinner"></div>Loading…</div>`;
  _load();
}

export function refreshGammaSection() {
  if (_el && !_loading) _load();
}

// 마켓 탭 만기 선택이 바뀌면 행사가별 감마만 다시 그린다
export function setGammaExpiries(dates) {
  _sel = Array.isArray(dates) ? [...dates] : null;
  const box = _el?.querySelector('#mk-gamma-strike');
  if (box && _m) box.innerHTML = _renderStrike();
}

async function _load() {
  _loading = true;
  try {
    const mk = await loadMarketContext();
    const t = mk?.idxTicker;
    if (!t) throw new Error('지수 옵션 데이터가 없습니다');
    const m = analyze(t, { ...mk.ctxBase, nowMs: Date.now(), closes: mk.idxCloses?.length ? mk.idxCloses : null }, { withTerm: true });
    if (!m) throw new Error('지수 분석에 쓸 미결제약정이 부족합니다');
    _mk = mk; _m = m;
    const isCombo = t.symbol === COMBO_SYMBOL && mk.combo?.ratio > 0;
    _ratio = isCombo ? mk.combo.ratio : 1;
    _unit = isCombo ? 'SPX' : 'SPY';
    _render();
  } catch (e) {
    console.warn('[gamma] 불러오기 실패', e);
    if (_el) _el.innerHTML = `<div class="jd-status jd-err" style="padding:12px 16px">감마 분석을 불러오지 못했습니다: ${_esc(e.message)}</div>`;
  } finally {
    _loading = false;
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

function _render() {
  if (!_el || !_m) return;
  const m = _m, v = toPriceUnits(m, _ratio);
  _w = _width();
  const combo = _mk.combo;
  const gexPos = m.gex >= 0;
  const notes = [
    _unit !== 'SPX' ? (_mk.comboNote ?? 'SPX 데이터가 없어 SPY로 봤습니다.') : null,
    !m.rv ? '종가를 못 받아 실현변동성은 비웠습니다.' : null,
  ].filter(Boolean);

  _el.innerHTML = `
  <div style="padding:10px 16px 14px">
    <div style="font-size:12px;color:var(--text3);margin-bottom:8px">
      ${_unit} ${_px(v.spot)} · 플립 ${v.flip ? _px(v.flip) : (m.flipSide === 'allPositive' ? '±12% 안 전부 양감마' : m.flipSide === 'allNegative' ? '±12% 안 전부 음감마' : '—')}
      · 콜월 ${_px(v.callWall)} · 풋 OI 피크 ${_px(v.putPeak)}
      · 데이터 ${_esc(combo?.spxDate ?? _mk.date ?? '—')} (하루 한 번 수집)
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
        <div class="metric-label">실현변동성 21일</div>
        <div class="metric-value">${m.rv != null ? (m.rv * 100).toFixed(1) + '%' : '—'}</div>
        <div class="metric-sub">SPY 종가 기준</div>
      </div>
      <div class="metric">
        <div class="metric-label">IV − 실현</div>
        <div class="metric-value ${m.ivMinusRv == null ? '' : m.ivMinusRv >= 0 ? 'up' : 'down'}">${m.ivMinusRv != null ? `${m.ivMinusRv >= 0 ? '+' : ''}${(m.ivMinusRv * 100).toFixed(1)}pt` : '—'}</div>
        <div class="metric-sub">${m.ivMinusRv == null ? '—' : m.ivMinusRv >= 0 ? 'IV가 실제 움직임보다 비쌈' : 'IV가 실제 움직임보다 쌈'}</div>
      </div>
    </div>

    <div class="jd-sub-title" style="font-weight:600;margin:6px 0">감마 텀스트럭처 (0~60일 만기 전부)</div>
    ${renderTermBlock(v, { width: _w })}

    <div class="jd-sub-title" style="font-weight:600;margin:14px 0 6px">행사가별 감마</div>
    <div id="mk-gamma-strike">${_renderStrike()}</div>

    <div class="jd-sub-title" style="font-weight:600;margin:14px 0 6px">가격별 GEX와 플립</div>
    ${renderProfileBlock(v, { width: _w })}

    <div class="jd-hint">
      ${_unit === 'SPX' ? `SPX 옵션을 SPY 단위로 바꿔 SPY 옵션과 합친 뒤(미결제약정의 약 ${Math.round((combo?.spxOiShare ?? 0) * 100)}%가 SPX), 가격만 SPX로 다시 바꿔 보여 줍니다(SPX ÷ SPY = ${_ratio.toFixed(2)}). 판단 탭 지수 국면과 같은 숫자입니다.` : ''}
      GEX는 현재가 1% 움직임당 딜러 델타 변화($), 딜러는 콜 롱·풋 숏으로 가정합니다.
    </div>
  </div>`;
}

// ── 행사가별 감마 막대 ─────────────────────────────────────────
function _renderStrike() {
  const m = _m, k = _ratio;
  const t = _mk.idxTicker;
  const have = new Set((t.expiries ?? []).map(e => e.expiry_date));
  const chosen = _sel ? _sel.filter(d => have.has(d)) : null;
  const sel = chosen ? new Set(chosen) : null;
  const legs = buildLegs(t.expiries, Date.now());
  const S = m.spot;
  const rows = strikeGamma(S, legs, { expiries: sel })
    .filter(r => Math.abs(r.strike - S) / S <= STRIKE_RANGE && (r.call || r.put));
  const selText = !_sel ? `0~60일 만기 전부 (${have.size}개)`
    : `마켓 탭에서 고른 만기 ${_sel.length}개 중 데이터가 있는 ${chosen.length}개`;
  if (!rows.length) return `<div class="jd-status">${selText}: 현재가 ±${STRIKE_RANGE * 100}% 안에 감마가 없습니다.</div>`;

  const W = _w || _width(), H = 230, L = 60, R = 12, Tp = 18, B = 40;
  const xs = rows.map(r => r.strike * k);
  const xmin = Math.min(...xs, S * k * (1 - STRIKE_RANGE)), xmax = Math.max(...xs, S * k * (1 + STRIKE_RANGE));
  const maxAbs = Math.max(1e-9, ...rows.flatMap(r => [Math.abs(r.call), Math.abs(r.put), Math.abs(r.net)]));
  const x = vv => L + (W - L - R) * (vv - xmin) / (xmax - xmin || 1);
  const y = vv => Tp + (H - Tp - B) * (1 - (vv + maxAbs) / (2 * maxAbs));
  const gaps = xs.slice(1).map((vv, i) => vv - xs[i]).filter(d => d > 0);
  const minGap = gaps.length ? Math.min(...gaps) : (xmax - xmin) / 20;
  const bw = Math.max(1.5, Math.min(14, (x(xmin + minGap) - x(xmin)) * 0.8));
  const bar = (cx, v0, color) => {
    const y0 = y(0), y1 = y(v0);
    return `<rect x="${(cx - bw / 2).toFixed(1)}" y="${Math.min(y0, y1).toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(0.5, Math.abs(y1 - y0)).toFixed(1)}" fill="${color}" opacity="0.55"/>`;
  };
  const bars = rows.map(r => {
    const cx = x(r.strike * k);
    return (r.call ? bar(cx, r.call, 'var(--green)') : '') + (r.put ? bar(cx, r.put, 'var(--red)') : '');
  }).join('');
  const net = rows.map((r, i) => `${i ? 'L' : 'M'}${x(r.strike * k).toFixed(1)},${y(r.net).toFixed(1)}`).join(' ');
  const vline = (vv, color, dash, label, dy = 0) => (vv == null || vv < xmin || vv > xmax) ? '' :
    `<line x1="${x(vv).toFixed(1)}" x2="${x(vv).toFixed(1)}" y1="${Tp}" y2="${H - B}" stroke="${color}" ${dash ? 'stroke-dasharray="4 3"' : ''}/>
     <text x="${x(vv).toFixed(1)}" y="${H - B + 13 + dy}" text-anchor="middle" class="jd-ax" fill="${color}">${label}</text>`;
  const v = toPriceUnits(m, k);
  // 큰 행사가 3개 (순감마 절댓값)
  const top = [...rows].sort((a, b) => Math.abs(b.net) - Math.abs(a.net)).slice(0, 3)
    .map(r => `${_num(r.strike * k)} <span class="${r.net >= 0 ? 'up' : 'down'}">${_m$(r.net)}</span>`).join(' · ');

  return `
  <div class="jd-term-summary">${selText} · 순감마가 큰 행사가: ${top}</div>
  <svg class="jd-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="행사가별 감마">
    <line x1="${L}" x2="${W - R}" y1="${y(0)}" y2="${y(0)}" stroke="var(--border2)"/>
    <text x="${L - 6}" y="${y(maxAbs) + 4}" text-anchor="end" class="jd-ax">${_m$(maxAbs)}</text>
    <text x="${L - 6}" y="${y(0) + 4}" text-anchor="end" class="jd-ax">0</text>
    <text x="${L - 6}" y="${y(-maxAbs) + 4}" text-anchor="end" class="jd-ax">${_m$(-maxAbs)}</text>
    ${bars}
    <path d="${net}" fill="none" stroke="var(--purple)" stroke-width="1.6"/>
    ${vline(v.putPeak, 'var(--red)', true, `풋 ${_num(v.putPeak)}`, 10)}
    ${vline(v.callWall, 'var(--green)', true, `콜월 ${_num(v.callWall)}`, 10)}
    ${vline(v.flip, 'var(--amber)', true, `G ${_num(v.flip)}`)}
    ${vline(v.spot, 'var(--text1)', false, `현재 ${_num(v.spot)}`)}
    <text x="${W - R}" y="${Tp - 4}" text-anchor="end" class="jd-ax">초록: 콜 몫 · 빨강: 풋 몫 · 보라 선: 순감마</text>
  </svg>
  <div class="jd-hint">행사가마다 걸린 GEX(현재가 1% 움직임당)입니다. 양수가 큰 행사가 근처에서는 딜러 헤지가 가격을 붙잡고, 음수가 큰 곳에서는 움직임을 키웁니다. ${_unit === 'SPX' ? `SPX 행사가로 표시했고, SPY와 합치면서 약 ${Math.round(_ratio)}포인트 간격으로 묶였습니다.` : ''}</div>`;
}

// ── 포맷 ─────────────────────────────────────────────────────────
function _m$(x) {
  if (x == null || !Number.isFinite(x)) return '—';
  const a = Math.abs(x);
  const s = a >= 1000 ? `${(a / 1000).toFixed(2)}B` : a >= 10 ? `${a.toFixed(0)}M` : a >= 1 ? `${a.toFixed(1)}M` : `${a.toFixed(2)}M`;
  return `${x < 0 ? '−' : ''}$${s}`;
}
function _num(x) { return x == null ? '—' : (x >= 1000 ? Math.round(x).toLocaleString('en-US') : x >= 100 ? x.toFixed(1) : x.toFixed(2)); }
function _px(x) { return x == null ? '—' : _num(x); }
function _esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
