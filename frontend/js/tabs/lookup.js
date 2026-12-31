/**
 * lookup.js — 조회 탭: 아무 종목이나 Market 탭과 같은 옵션 분석으로 보기
 *
 * 화면과 계산은 market.js의 createMarketView를 그대로 쓰고(id 접두어 lk-),
 * 데이터만 /api/lookup/dex/:symbol (Railway 계산 + Worker KV 10분 캐시)에서 받는다.
 * 옵션 데이터 자동 갱신은 하지 않는다 — 공급자 호출(크레딧)이 늘지 않게 '새로 받기' 버튼으로만.
 * 현재가만 /api/lookup/quote/:symbol (Railway → Finnhub, 없으면 Yahoo, 크레딧 없음)에서 장중 15초마다 새로 받아
 * 히트맵·Key Level의 현재가 선을 옮긴다. 탭이 안 보이거나 장이 닫혀 있으면 받지 않는다.
 */

import { CF_API } from '../config.js';
import { createMarketView } from './market.js';
import { renderStockScenario } from '../stock-scenario.js';
import { renderIvStructure } from '../iv-structure.js';
import { renderOptionCheck } from '../option-check.js';
import { renderStockGamma, setStockGammaExpiries } from '../gamma-section.js';
import { loadMarketContext } from './judge.js';
import { toJudgeTicker } from './stock-judge.js';
import { makeContext } from '../judge-engine.js';

const SYMBOL_RE = /^[A-Z][A-Z0-9]{0,5}([.\-][A-Z])?$/;
const LAST_KEY  = 'dexboard:lookup:last';

export const QUOTE_POLL_MS = 15_000;

let _view = null;
let _busy = false;
let _quoteTimer = null;
let _quoteBusy  = false;

export function normalizeSymbol(raw) {
  const s = String(raw ?? '').trim().toUpperCase();
  return SYMBOL_RE.test(s) ? s : null;
}

// 가장 가까운 만기(7일 이상)의 ATM IV
export function nearAtmIv(expirations) {
  const rows = Object.entries(expirations ?? {})
    .map(([exp, e]) => ({ exp, dte: e?.dte, iv: e?.atm_iv }))
    .filter(r => r.dte >= 7 && r.iv > 0)
    .sort((a, b) => a.dte - b.dte);
  return rows[0]?.iv ?? null;
}

export function nearestExpiry(expirations) {
  return Object.keys(expirations ?? {}).sort()[0] ?? null;
}

function _fmtEt(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (isNaN(d)) return null;
  return d.toLocaleString('ko-KR', {
    timeZone: 'America/New_York', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
  }) + ' ET';
}

export function describeFreshness(body) {
  const parts = [];
  const dataAt = _fmtEt(body.data_updated_at);
  if (dataAt) parts.push(`시세 ${dataAt}`);
  if (body.cached && body.age_sec != null) {
    const m = Math.round(body.age_sec / 60);
    parts.push(m < 1 ? '방금 계산' : `${m}분 전 계산`);
  } else {
    parts.push('방금 계산');
  }
  if (body.stale) parts.push('새로 받기 실패 → 이전 결과');
  return parts.join(' · ');
}

// 현재가를 받아 올 때인지 (장 상태를 모르면 받는다 — 비용이 없어서)
export function shouldPollQuote({ symbol, hidden, tabActive, marketState }) {
  if (!symbol || hidden || !tabActive) return false;
  return marketState == null || marketState === 'REGULAR';
}

// "+1.23% · 오전 10:31 ET" 같은 현재가 아래 줄
export function describeQuote(q) {
  const parts = [];
  if (q?.change_pct != null && isFinite(q.change_pct)) {
    parts.push(`${q.change_pct > 0 ? '+' : ''}${q.change_pct.toFixed(2)}%`);
  }
  const t = q?.market_time ? new Date(q.market_time) : null;
  if (t && !isNaN(t)) {
    parts.push(t.toLocaleTimeString('ko-KR', {
      timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', second: '2-digit',
    }) + ' ET');
  }
  return parts.join(' · ');
}

async function _fetchLookup(symbol, { refresh = false } = {}) {
  const url = `${CF_API}/api/lookup/dex/${encodeURIComponent(symbol)}${refresh ? '?refresh=1' : ''}`;
  let res, body;
  try {
    res  = await fetch(url, { signal: AbortSignal.timeout(75_000) });
    body = await res.json().catch(() => null);
  } catch (e) {
    return { error: `서버 연결 실패: ${e.message}` };
  }
  if (!body?.expirations) {
    return { error: body?.error ?? `조회 실패 (HTTP ${res.status})`, reason: body?.reason };
  }
  const iv = nearAtmIv(body.expirations);
  return {
    data:       { expirations: body.expirations, updated_at: body.updated_at },
    spot:       body.spot,
    secondText: iv ? `${(iv * 100).toFixed(1)}%` : '--',
    tsText:     describeFreshness(body),
    body,
  };
}

// ── 공개 API ──────────────────────────────────────────────
// 다른 탭(Screener)에서 종목을 넘겨 조회 탭을 연다
//   아직 안 열렸으면 마지막 종목으로 기록해 두고(initLookup이 그 종목으로 연다), 받는 중이면 끝난 뒤 연다
let _pendingSym = null;
export function openLookupSymbol(raw) {
  const sym = normalizeSymbol(raw);
  if (!sym) return;
  if (!_view) { try { localStorage.setItem(LAST_KEY, sym); } catch (_) {} return; }
  if (_busy) { if (_el('lk-input')?.value !== sym) _pendingSym = sym; return; }
  if (_view.getSymbol() === sym && _el('lk-body')?.style.display !== 'none') return;
  _lookup(sym);
}

export function initLookup() {
  let lastBody = null;

  _view = createMarketView({
    prefix:        'lk',
    tsId:          'lookup-ts',
    symbolToggleId: null,
    defaultSymbol: null,
    pollMs:        0,
    termMode:      'stock',
    nearWindow:    (spot) => spot * 0.03,                       // SPY 20pt ≈ 3%
    levelTol:      (spot) => ({ wall: spot * 0.003, flip: spot * 0.0015 }),
    shortLabel:    '최근월물',
    shortExpiry:   (expirations) => nearestExpiry(expirations),
    async fetchData(symbol, opts) {
      const r = await _fetchLookup(symbol, opts);
      lastBody = r.body ?? null;
      return r;
    },
    onError: (msg) => _setStatus(msg, 'error'),
    onExpiriesApplied: (dates) => setStockGammaExpiries(dates),   // 행사가별 감마가 만기 선택을 따른다
  });
  _view.init();

  const input = _el('lk-input');
  const go    = () => _lookup(input.value);
  _el('lk-go-btn')?.addEventListener('click', go);
  input?.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
  input?.addEventListener('input', _debounce(() => _suggest(input.value), 250));
  _el('lk-refresh-btn')?.addEventListener('click', () => {
    const sym = _view.getSymbol();
    if (sym) _lookup(sym, { refresh: true });
  });

  _loadRecent();

  // 현재가 자동 갱신 (옵션 데이터는 그대로, 크레딧 없음)
  if (!_quoteTimer) _quoteTimer = setInterval(() => _pollQuote(), QUOTE_POLL_MS);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) _pollQuote(); });
  window.addEventListener('marketStateChanged', ({ detail }) => {
    if (detail?.marketState === 'REGULAR') _pollQuote();
  });

  // 마지막으로 본 종목을 다시 열기 (캐시가 있으면 크레딧 없이 바로 뜸)
  let last = null;
  try { last = localStorage.getItem(LAST_KEY); } catch (_) {}
  if (normalizeSymbol(last)) { input.value = last; _lookup(last); }

  // 결과 직후 처리 (stale 안내)
  _afterLoad = (sym) => {
    if (lastBody) {
      _renderLookupGamma(lastBody, sym);
      const ivt = _el('lk-iv-title'); if (ivt) ivt.textContent = sym;
      renderIvStructure(_el('lk-iv'), lastBody, sym);
      const oct = _el('lk-oc-title'); if (oct) oct.textContent = sym;
      renderOptionCheck(_el('lk-oc'), lastBody, sym);
      renderStockScenario(_el('lk-scenario'), lastBody, sym);
    }
    if (lastBody?.stale && lastBody.refresh_error?.error) {
      _setStatus(`${sym}: 새로 받지 못해 이전 결과를 보여 드립니다 — ${lastBody.refresh_error.error}`, 'warn');
    }
  };
}

export function refreshLookup() {
  // 탭 재방문 때 옵션 데이터는 다시 부르지 않음 (크레딧 절약). 필요하면 '새로 받기'.
  // 현재가만 바로 새로 받는다 (크레딧 없음).
  _pollQuote();
}

async function _pollQuote({ force = false } = {}) {
  const sym = _view?.getSymbol();
  if (!sym || _quoteBusy || _el('lk-body')?.style.display === 'none') return;
  if (!force && !shouldPollQuote({
    symbol:      sym,
    hidden:      document.hidden,
    tabActive:   _el('tab-lookup')?.classList.contains('active') ?? true,
    marketState: window._marketState,
  })) return;

  _quoteBusy = true;
  try {
    const res = await fetch(`${CF_API}/api/lookup/quote/${encodeURIComponent(sym)}`,
      { signal: AbortSignal.timeout(15_000) });
    const q = res.ok ? await res.json().catch(() => null) : null;
    if (!q?.ok || !(q.price > 0) || q.symbol !== _view.getSymbol()) return;
    _view.setSpot(q.price);
    const sub = _el('lk-spy-sub');
    if (sub) sub.textContent = describeQuote(q) || 'current price';
  } catch (_) {
    /* 현재가는 다음 차례에 다시 시도 — 화면은 마지막 값 그대로 */
  } finally {
    _quoteBusy = false;
  }
}

let _afterLoad = () => {};

// 감마 분석 (종목): 시장 기준(IV 방향 등)이 있어야 국면 카드가 맞게 나온다
async function _renderLookupGamma(body, sym) {
  const el = _el('lk-gamma');
  if (!el) return;
  const title = _el('lk-gamma-title');
  if (title) title.textContent = sym;
  el.innerHTML = `<div class="loading"><div class="spinner"></div>Loading…</div>`;
  const mk = await loadMarketContext().catch(() => null);
  if (_view?.getSymbol() !== sym) return;
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const base = mk?.ctxBase ?? makeContext({ nowMs: Date.now(), today, vixNow: null, vixHist: [] });
  const closes = (body.closes ?? []).map(r => r.close).filter(v => v > 0);
  const long = (body.closes_1y ?? []).filter(v => v > 0);   // 예전 캐시 응답엔 없음 → 1년 칸만 비움
  renderStockGamma(el, toJudgeTicker(sym, body.spot, body.expirations), base, closes, describeFreshness(body), long);
}

async function _lookup(raw, opts = {}) {
  const sym = normalizeSymbol(raw);
  if (!sym) { _setStatus('티커 형식을 확인해 주세요 (예: NVDA, BRK.B)', 'error'); return; }
  if (_busy) return;
  _busy = true;
  _el('lk-go-btn').disabled = true;
  _el('lk-refresh-btn').disabled = true;
  _el('lk-input').value = sym;
  _setStatus(`${sym} 옵션체인 받는 중… (처음 조회는 10~30초 걸릴 수 있어요)`);

  const result = await _view.load(sym, opts);
  _busy = false;
  _el('lk-go-btn').disabled = false;

  if (result === true) {
    _el('lk-body').style.display = '';
    _el('lk-sym-label').textContent = sym;
    _el('lk-term-title').textContent = sym;
    _el('lk-refresh-btn').disabled = false;
    _setStatus('');
    _afterLoad(sym);
    const sub = _el('lk-spy-sub');
    if (sub) sub.textContent = '조회 시점 가격';
    _pollQuote({ force: true });
    try { localStorage.setItem(LAST_KEY, sym); } catch (_) {}
    _loadRecent();
  } else if (result !== false) {
    // 실패: 이전 종목 화면이 남아 있으면 숨겨서 헷갈리지 않게
    _el('lk-body').style.display = 'none';
    _el('lookup-ts').textContent = '—';
  }
  if (_pendingSym) { const p = _pendingSym; _pendingSym = null; if (p !== sym) _lookup(p); }
}

function _setStatus(msg, kind = 'info') {
  const el = _el('lk-status');
  if (!el) return;
  el.textContent = msg;
  el.style.color = kind === 'error' ? 'var(--red)' : kind === 'warn' ? 'var(--amber)' : 'var(--text3)';
  el.style.display = msg ? '' : 'none';
}

async function _loadRecent() {
  const box = _el('lk-recent');
  if (!box) return;
  try {
    const res  = await fetch(`${CF_API}/api/lookup/recent`);
    const data = res.ok ? await res.json() : null;
    const list = (data?.symbols ?? []).map(x => x.symbol).filter(normalizeSymbol);
    box.innerHTML = list.length
      ? '<span style="font-size:11px;color:var(--text3);align-self:center">최근</span>' +
        list.map(s => `<button class="toggle-btn lk-recent-btn" data-sym="${s}"
          style="font-family:var(--mono);font-size:11px;padding:2px 8px">${s}</button>`).join('')
      : '';
    box.querySelectorAll('.lk-recent-btn').forEach(b =>
      b.addEventListener('click', () => _lookup(b.dataset.sym)));
  } catch (_) { /* 최근 목록은 없어도 됨 */ }
}

async function _suggest(q) {
  q = q.trim().toUpperCase();
  const dl = _el('lk-suggest');
  if (!dl || q.length < 1) return;
  try {
    const res  = await fetch(`${CF_API}/api/symbols?q=${encodeURIComponent(q)}`);
    const data = res.ok ? await res.json() : null;
    dl.innerHTML = (data?.symbols ?? []).slice(0, 8).map(s => {
      const sym  = String(s.symbol ?? '').replace(/[<>"&]/g, '');
      const name = String(s.name ?? '').replace(/[<>"&]/g, '');
      return `<option value="${sym}">${name}</option>`;
    }).join('');
  } catch (_) { /* 자동완성 실패는 무시 */ }
}

function _debounce(fn, ms) {
  let t = null;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

function _el(id) { return document.getElementById(id); }
