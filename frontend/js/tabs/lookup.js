/**
 * lookup.js — 조회 탭: 아무 종목이나 Market 탭과 같은 옵션 분석으로 보기
 *
 * 화면과 계산은 market.js의 createMarketView를 그대로 쓰고(id 접두어 lk-),
 * 데이터만 /api/lookup/dex/:symbol (Railway 계산 + Worker KV 10분 캐시)에서 받는다.
 * 자동 갱신은 하지 않는다 — 공급자 호출(크레딧)이 늘지 않게 '새로 받기' 버튼으로만.
 *
 * '판단' 보기: 같은 조회 결과(체인 + 일별 종가)로 판단 탭 엔진(국면·플립 거리·IV−실현·
 * 감마 텀스트럭처·바나/참 관문)을 돌려 judge.js의 renderStockJudge로 그린다.
 * 시장 기준(SPY IV 방향, 지수 국면)은 judge.js의 loadMarketContext가 준다. 공급자 호출은 늘지 않는다.
 */

import { CF_API } from '../config.js';
import { createMarketView } from './market.js';
import { loadMarketContext, renderStockJudge } from './judge.js';

const SYMBOL_RE = /^[A-Z][A-Z0-9]{0,5}([.\-][A-Z])?$/;
const LAST_KEY  = 'dexboard:lookup:last';
const MODE_KEY  = 'dexboard:lookup:mode';

let _view = null;
let _busy = false;
let _mode = 'chart';      // 'chart' | 'judge'
let _cur  = null;         // 지금 보이는 조회 결과 { symbol, body }
let _judgeToken = 0;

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

// 조회 응답의 expirations(dex:spy 형식) → 판단 엔진이 읽는 종목 모양 (/api/v2/chains의 ticker와 같음)
export function toJudgeTicker(symbol, spot, expirations) {
  const expiries = Object.entries(expirations ?? {})
    .map(([date, e]) => ({
      expiry_date: date,
      dte:         e?.dte ?? null,
      atm_iv:      e?.atm_iv ?? null,
      strikes: (e?.strikes ?? []).map(s => ({
        strike:  s.strike,
        // 판단용 실제 미결제약정. 예전 캐시 응답(필드 없음)이면 Market 탭 값으로 대신
        call_oi: s.call_oi ?? s.callOI ?? 0,
        put_oi:  s.put_oi  ?? s.putOI  ?? 0,
        call_iv: s.call_iv ?? null,
        put_iv:  s.put_iv  ?? null,
        avg_iv:  s.avg_iv  ?? null,
      })),
    }))
    .filter(e => e.dte != null && e.strikes.length)
    .sort((a, b) => a.expiry_date.localeCompare(b.expiry_date));
  return { symbol, spot_price: spot, groups: '', expiries };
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
let _lastBodyRef = () => null;

export function initLookup() {
  let lastBody = null;
  _lastBodyRef = () => lastBody;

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

  // 옵션 차트 / 판단 보기 전환
  try { if (localStorage.getItem(MODE_KEY) === 'judge') _mode = 'judge'; } catch (_) {}
  document.querySelectorAll('#lk-mode [data-mode]').forEach(b =>
    b.addEventListener('click', () => _setMode(b.dataset.mode)));
  _applyMode();

  // 마지막으로 본 종목을 다시 열기 (캐시가 있으면 크레딧 없이 바로 뜸)
  let last = null;
  try { last = localStorage.getItem(LAST_KEY); } catch (_) {}
  if (normalizeSymbol(last)) { input.value = last; _lookup(last); }

  // 결과 직후 처리 (stale 안내)
  _afterLoad = (sym) => {
    if (lastBody?.stale && lastBody.refresh_error?.error) {
      _setStatus(`${sym}: 새로 받지 못해 이전 결과를 보여 드립니다 — ${lastBody.refresh_error.error}`, 'warn');
    }
  };
}

export function refreshLookup() {
  // 탭 재방문 때는 다시 부르지 않음 (크레딧 절약). 필요하면 '새로 받기'.
}

let _afterLoad = () => {};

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
    _cur = { symbol: sym, body: _lastBodyRef() };
    _applyMode();
    _afterLoad(sym);
    try { localStorage.setItem(LAST_KEY, sym); } catch (_) {}
    _loadRecent();
  } else if (result !== false) {
    // 실패: 이전 종목 화면이 남아 있으면 숨겨서 헷갈리지 않게
    _el('lk-body').style.display = 'none';
    _el('lookup-ts').textContent = '—';
    _cur = null;
    _judgeToken++;
    const jd = _el('lk-judge');
    if (jd) { jd.style.display = 'none'; jd.innerHTML = ''; }
  }
}

function _setMode(mode) {
  _mode = mode === 'judge' ? 'judge' : 'chart';
  try { localStorage.setItem(MODE_KEY, _mode); } catch (_) {}
  _applyMode();
}

function _applyMode() {
  document.querySelectorAll('#lk-mode [data-mode]').forEach(b =>
    b.classList.toggle('active', b.dataset.mode === _mode));
  const body = _el('lk-body'), jd = _el('lk-judge');
  if (!_cur) return;   // 결과가 없으면 둘 다 숨김 상태 그대로
  if (_mode === 'judge') {
    if (body) body.style.display = 'none';
    if (jd) jd.style.display = '';
    _renderJudge();
  } else {
    if (jd) jd.style.display = 'none';
    if (body) body.style.display = '';
    window.dispatchEvent(new Event('resize'));   // 숨겨진 동안 그린 차트 크기 맞추기
  }
}

async function _renderJudge() {
  const jd = _el('lk-judge');
  if (!jd || !_cur?.body) return;
  const { symbol, body } = _cur;
  if (jd.dataset.for === `${symbol}|${body.updated_at}`) return;   // 같은 결과면 다시 그리지 않음
  const token = ++_judgeToken;
  jd.innerHTML = '<div class="jd-wrap"><div class="jd-status">시장 기준(SPY IV·지수 국면) 불러오는 중…</div></div>';
  let market = null, marketError = null;
  try { market = await loadMarketContext(); }
  catch (e) { marketError = e.message; }
  if (token !== _judgeToken || _cur?.symbol !== symbol) return;   // 그 사이 다른 종목을 조회함
  renderStockJudge(jd, toJudgeTicker(symbol, body.spot, body.expirations), body.closes ?? null, market,
    { marketError, sourceNote: describeFreshness(body) });
  jd.dataset.for = `${symbol}|${body.updated_at}`;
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
