// ============================================
// iv-structure.js — 조회 탭 'IV 구조' (Structure 탭의 IV 기간구조·스큐·스마일을 조회 데이터로)
//   1. 만기별 ATM IV 곡선: 30일 IV, 가까운 만기가 튀면 이벤트(실적 등) 의심, 30일 vs 긴 만기로 역전 여부
//   2. 만기별 스큐: (OTM 콜 IV − OTM 풋 IV) ÷ ATM IV. 음수 = 풋 쪽이 비쌈, 양수 = 콜 쪽이 비쌈
//   3. 행사가별 스마일: 고른 만기의 콜 IV·풋 IV (현재가 ±15%)
// 조회 응답(body.expirations)만 써서 크레딧이 더 들지 않는다. 그림 규칙은 gamma-section.js와 같다
// (섹션 폭에 맞춘 SVG, 축 글씨 10px .jd-ax)
// ============================================
import { constantMaturityIv } from './judge-engine.js';

export const IVS = { eventRatio: 1.25, eventMaxDte: 21, frontMinDte: 2, smilePct: 0.15, longMinDte: 50 };

// body.expirations → 만기 점 목록 (오름차순)
export function termPoints(expirations) {
  return Object.entries(expirations ?? {})
    .map(([date, e]) => ({
      date, dte: e?.dte ?? null, atmIv: e?.atm_iv ?? null, skew: e?.iv_skew ?? null,
      otmCall: e?.otm_call_iv ?? null, otmPut: e?.otm_put_iv ?? null, type: e?.expiry_type ?? null,
    }))
    .filter(p => p.dte != null && p.dte >= 0 && p.atmIv > 0.02)
    .sort((a, b) => a.dte - b.dte || a.date.localeCompare(b.date));
}

// 요약: 30일 IV, 가까운 만기와 이벤트 의심, 긴 만기와 역전 여부, 30일 근처 스큐
export function ivSummary(points) {
  const iv30 = constantMaturityIv(points.map(p => ({ dte: p.dte, atm_iv: p.atmIv })), 30);
  const front = points.find(p => p.dte >= IVS.frontMinDte) ?? null;
  const event = !!(iv30 && front && front.dte <= IVS.eventMaxDte && front.atmIv >= iv30 * IVS.eventRatio);
  const long = [...points].reverse().find(p => p.dte >= IVS.longMinDte) ?? null;
  const inverted = iv30 && long ? iv30 > long.atmIv : null;
  const sk = points.filter(p => p.skew != null && p.dte >= 7).sort((a, b) => Math.abs(a.dte - 30) - Math.abs(b.dte - 30))[0] ?? null;
  return { iv30, front, event, long, inverted, skew30: sk };
}

// 고른 만기의 스마일 (현재가 ±15%)
export function smileRows(exp, spot, pct = IVS.smilePct) {
  return (exp?.strikes ?? [])
    .filter(s => s.strike >= spot * (1 - pct) - 1e-9 && s.strike <= spot * (1 + pct) + 1e-9)
    .map(s => ({ strike: s.strike, call: s.call_iv > 0.02 ? s.call_iv : null, put: s.put_iv > 0.02 ? s.put_iv : null }))
    .filter(r => r.call != null || r.put != null)
    .sort((a, b) => a.strike - b.strike);
}

// 기본으로 보여 줄 스마일 만기: 30일에 가장 가까운 월물, 없으면 30일에 가장 가까운 만기
export function defaultSmileExpiry(points) {
  const by30 = (a, b) => Math.abs(a.dte - 30) - Math.abs(b.dte - 30);
  const pool = points.filter(p => p.dte >= 7);
  return ([...pool].filter(p => p.type === 'monthly').sort(by30)[0] ?? [...pool].sort(by30)[0] ?? points[0])?.date ?? null;
}

// ─── 화면 ────────────────────────────────────────────────────────
const _st = { el: null, body: null, sym: null, sel: null, w: 0 };
const pctTxt = (x, d = 1) => x == null ? '—' : `${(x * 100).toFixed(d)}%`;
const md = d => d ? `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}` : '—';
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function _width() {
  const w = Math.round((_st.el?.clientWidth ?? 0) - 32);
  return w > 200 ? w : 760;
}
let _rt = null;
if (typeof window !== 'undefined') {
  window.addEventListener('resize', () => {
    clearTimeout(_rt);
    _rt = setTimeout(() => { if (_st.body && _st.el?.clientWidth && Math.abs(_width() - _st.w) > 24) _render(); }, 200);
  });
}

export function renderIvStructure(el, body, sym) {
  _st.el = el; _st.body = body; _st.sym = sym;
  const pts = termPoints(body?.expirations);
  if (!_st.sel || !body?.expirations?.[_st.sel]) _st.sel = defaultSmileExpiry(pts);
  _render();
}

function _render() {
  const el = _st.el;
  if (!el) return;
  _st.w = _width();
  const pts = termPoints(_st.body?.expirations);
  if (pts.length < 2) { el.innerHTML = `<div class="jd-status" style="padding:12px 16px">만기별 IV가 모자라 IV 구조를 그릴 수 없습니다.</div>`; return; }
  const s = ivSummary(pts);
  const spot = Number(_st.body?.spot);
  const lines = [
    `30일 IV <b>${pctTxt(s.iv30)}</b>`,
    s.front ? `가장 가까운 만기 ${md(s.front.date)} (${s.front.dte}일) <b>${pctTxt(s.front.atmIv)}</b>${s.event ? ' <span class="jd-badge jd-badge-warn">이벤트 의심</span>' : ''}` : '',
    s.long ? `긴 만기 ${md(s.long.date)} (${s.long.dte}일) ${pctTxt(s.long.atmIv)} → ${s.inverted ? '<b class="down">역전</b>' : '정상'}` : '',
    s.skew30 ? `30일 근처 스큐 <b class="${s.skew30.skew >= 0 ? 'up' : 'down'}">${(s.skew30.skew * 100).toFixed(1)}%</b> (${s.skew30.skew >= 0 ? '콜 쪽이 비쌈' : '풋 쪽이 비쌈'})` : '',
  ].filter(Boolean).join(' · ');
  el.innerHTML = `<div style="padding:12px 16px">
    <div class="jd-term-summary">${lines}</div>
    ${_termSvg(pts, s)}
    ${_skewSvg(pts)}
    ${_smileHtml(pts, spot)}
    <div class="jd-hint">가까운 만기 IV가 30일 IV보다 ${Math.round((IVS.eventRatio - 1) * 100)}% 넘게 높으면(${IVS.eventMaxDte}일 안 만기) 실적 같은 일정이 그 만기에 들어 있을 수 있습니다. 30일 IV가 긴 만기보다 높으면 역전으로, 단기 불안이 크다는 뜻입니다. 스큐는 (OTM 콜 IV − OTM 풋 IV) ÷ ATM IV로, 주식은 보통 음수(풋이 비쌈)이고 0에 가까워지거나 양수가 되면 콜 수요가 늘었다는 뜻입니다.</div>
  </div>`;
  el.querySelectorAll('[data-ivs-exp]').forEach(b => b.addEventListener('click', () => { _st.sel = b.dataset.ivsExp; _render(); }));
}

// 1. 만기별 ATM IV 곡선
function _termSvg(pts, s) {
  const W = _st.w, H = 200, L = 46, R = 14, T = 14, B = 34;
  const maxD = Math.max(...pts.map(p => p.dte), 30);
  const ivs = pts.map(p => p.atmIv);
  let lo = Math.min(...ivs, s.iv30 ?? Infinity), hi = Math.max(...ivs, s.iv30 ?? -Infinity);
  const pad = Math.max((hi - lo) * 0.15, 0.01); lo = Math.max(0, lo - pad); hi += pad;
  const x = d => L + (W - L - R) * d / maxD;
  const y = v => T + (H - T - B) * (1 - (v - lo) / (hi - lo));
  const path = pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.dte).toFixed(1)},${y(p.atmIv).toFixed(1)}`).join(' ');
  const dots = pts.map(p => {
    const ev = s.event && p === s.front;
    return `<circle cx="${x(p.dte).toFixed(1)}" cy="${y(p.atmIv).toFixed(1)}" r="${p.type === 'monthly' ? 4 : 2.8}" fill="${ev ? 'var(--amber)' : p.type === 'monthly' ? 'var(--purple)' : 'var(--blue, #60a5fa)'}"><title>${p.date} (${p.dte}일) ATM IV ${pctTxt(p.atmIv)}${p.type === 'monthly' ? ' · 월물' : ''}</title></circle>`;
  }).join('');
  const ticks = [lo, (lo + hi) / 2, hi].map(v => `<text x="${L - 6}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end" class="jd-ax">${(v * 100).toFixed(0)}%</text>`).join('');
  // x축: 월물 날짜만 (겹치면 생략)
  let lastX = -99;
  const xl = pts.filter(p => p.type === 'monthly' || p === pts[0]).map(p => {
    const px = x(p.dte); if (px - lastX < 40) return ''; lastX = px;
    return `<text x="${px.toFixed(1)}" y="${H - B + 14}" text-anchor="middle" class="jd-ax">${md(p.date)}</text>`;
  }).join('');
  const iv30 = s.iv30 ? `<line x1="${L}" x2="${W - R}" y1="${y(s.iv30).toFixed(1)}" y2="${y(s.iv30).toFixed(1)}" stroke="var(--text3)" stroke-dasharray="4 3"/>
    <text x="${W - R}" y="${(y(s.iv30) - 4).toFixed(1)}" text-anchor="end" class="jd-ax">30일 ${pctTxt(s.iv30)}</text>` : '';
  return `<div style="font-size:11px;color:var(--text3);margin:4px 0 2px">만기별 ATM IV · 보라 큰 점: 월물 · 주황: 이벤트 의심 · 점선: 30일 IV</div>
  <svg class="jd-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="만기별 ATM IV">
    ${ticks}${iv30}
    <path d="${path}" fill="none" stroke="var(--blue, #60a5fa)" stroke-width="1.6"/>
    ${dots}${xl}
    <text x="${W - R}" y="${H - 4}" text-anchor="end" class="jd-ax">남은 일수 →</text>
  </svg>`;
}

// 2. 만기별 스큐 막대
function _skewSvg(pts) {
  const rows = pts.filter(p => p.skew != null && p.dte >= 1);
  if (!rows.length) return '';
  const W = _st.w, H = 150, L = 46, R = 14, T = 12, B = 30;
  const maxAbs = Math.max(0.02, ...rows.map(r => Math.abs(r.skew)));
  const slot = (W - L - R) / rows.length, bw = Math.max(3, Math.min(26, slot * 0.6));
  const y = v => T + (H - T - B) * (1 - (v + maxAbs) / (2 * maxAbs));
  let lastX = -99;
  const bars = rows.map((r, i) => {
    const cx = L + slot * (i + 0.5);
    const y0 = y(0), y1 = y(r.skew);
    const lab = (cx - lastX >= 34 && (r.type === 'monthly' || i === 0)) ? ((lastX = cx), `<text x="${cx.toFixed(1)}" y="${H - B + 14}" text-anchor="middle" class="jd-ax">${md(r.date)}</text>`) : '';
    return `<rect x="${(cx - bw / 2).toFixed(1)}" y="${Math.min(y0, y1).toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(0.5, Math.abs(y1 - y0)).toFixed(1)}" fill="${r.skew >= 0 ? 'var(--green)' : 'var(--red)'}" opacity="${r.type === 'monthly' ? 0.8 : 0.5}"><title>${r.date} (${r.dte}일) 스큐 ${(r.skew * 100).toFixed(1)}% · OTM 콜 ${pctTxt(r.otmCall)} · OTM 풋 ${pctTxt(r.otmPut)}</title></rect>${lab}`;
  }).join('');
  return `<div style="font-size:11px;color:var(--text3);margin:10px 0 2px">만기별 스큐 · 빨강: 풋 쪽이 비쌈 · 초록: 콜 쪽이 비쌈 · 진한 막대: 월물</div>
  <svg class="jd-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="만기별 스큐">
    <line x1="${L}" x2="${W - R}" y1="${y(0)}" y2="${y(0)}" stroke="var(--border2)"/>
    <text x="${L - 6}" y="${(y(maxAbs) + 4).toFixed(1)}" text-anchor="end" class="jd-ax">+${(maxAbs * 100).toFixed(0)}%</text>
    <text x="${L - 6}" y="${(y(0) + 4).toFixed(1)}" text-anchor="end" class="jd-ax">0</text>
    <text x="${L - 6}" y="${(y(-maxAbs) + 4).toFixed(1)}" text-anchor="end" class="jd-ax">−${(maxAbs * 100).toFixed(0)}%</text>
    ${bars}
  </svg>`;
}

// 3. 행사가별 스마일 (만기 고르기)
function _smileHtml(pts, spot) {
  const chips = pts.filter(p => p.dte >= 1).slice(0, 12).map(p =>
    `<button class="toggle-btn${p.date === _st.sel ? ' active' : ''}" data-ivs-exp="${esc(p.date)}" style="font-size:12px;padding:2px 8px">${md(p.date)}${p.type === 'monthly' ? '·월' : ''}</button>`).join('');
  const exp = _st.body?.expirations?.[_st.sel];
  const rows = spot > 0 ? smileRows(exp, spot) : [];
  const head = `<div style="font-size:11px;color:var(--text3);margin:10px 0 4px">행사가별 IV (스마일) · 초록: 콜 IV · 빨강: 풋 IV · 세로선: 현재가</div>
    <div style="display:flex;flex-wrap:wrap;gap:4px;margin-bottom:4px">${chips}</div>`;
  if (rows.length < 3) return `${head}<div class="jd-status">이 만기는 현재가 ±${Math.round(IVS.smilePct * 100)}% 안에 IV가 있는 행사가가 모자랍니다.</div>`;
  const W = _st.w, H = 190, L = 46, R = 14, T = 12, B = 30;
  const xs = rows.map(r => r.strike);
  const xmin = Math.min(...xs), xmax = Math.max(...xs);
  const vals = rows.flatMap(r => [r.call, r.put]).filter(v => v != null);
  let lo = Math.min(...vals), hi = Math.max(...vals);
  const pad = Math.max((hi - lo) * 0.12, 0.01); lo = Math.max(0, lo - pad); hi += pad;
  const x = k => L + (W - L - R) * (k - xmin) / Math.max(xmax - xmin, 1e-9);
  const y = v => T + (H - T - B) * (1 - (v - lo) / (hi - lo));
  const line = (k, color) => {
    const p = rows.filter(r => r[k] != null);
    if (p.length < 2) return '';
    return `<path d="${p.map((r, i) => `${i ? 'L' : 'M'}${x(r.strike).toFixed(1)},${y(r[k]).toFixed(1)}`).join(' ')}" fill="none" stroke="${color}" stroke-width="1.5"/>`;
  };
  const ticks = [lo, (lo + hi) / 2, hi].map(v => `<text x="${L - 6}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end" class="jd-ax">${(v * 100).toFixed(0)}%</text>`).join('');
  const nX = Math.max(2, Math.min(6, Math.floor((W - L - R) / 80)));
  const xt = Array.from({ length: nX + 1 }, (_, i) => xmin + (xmax - xmin) * i / nX)
    .map(k => `<text x="${x(k).toFixed(1)}" y="${H - B + 14}" text-anchor="middle" class="jd-ax">${k >= 100 ? Math.round(k) : k.toFixed(1)}</text>`).join('');
  const sx = spot >= xmin && spot <= xmax ? `<line x1="${x(spot).toFixed(1)}" x2="${x(spot).toFixed(1)}" y1="${T}" y2="${H - B}" stroke="var(--text1)" stroke-dasharray="3 3"/>` : '';
  return `${head}
  <svg class="jd-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="행사가별 IV">
    ${ticks}${sx}${line('put', 'var(--red)')}${line('call', 'var(--green)')}${xt}
  </svg>`;
}
