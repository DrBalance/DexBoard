/**
 * stock-judge.js — 종목 판단 탭: 아무 종목이나 판단 탭과 같은 국면 분석으로 보기
 *
 * 데이터는 조회 탭과 같은 /api/lookup/dex/:symbol (Railway 계산 + Worker KV 10분 캐시)을 쓴다.
 * 두 탭이 같은 캐시를 나눠 써서, 한쪽에서 본 종목은 다른 쪽에서 크레딧 없이 바로 뜬다.
 * 화면과 계산은 judge.js(renderStockJudge, loadMarketContext)와 judge-engine.js 그대로.
 * 자동 갱신은 하지 않는다 — 공급자 호출(크레딧)이 늘지 않게 '새로 받기' 버튼으로만.
 */

import { CF_API } from '../config.js';
import { loadMarketContext, renderStockJudge } from './judge.js';

const SYMBOL_RE = /^[A-Z][A-Z0-9]{0,5}([.\-][A-Z])?$/;
const LAST_KEY  = 'dexboard:stockjudge:last';

let _busy = false;
let _symbol = null;
let _token = 0;

export function normalizeSymbol(raw) {
  const s = String(raw ?? '').trim().toUpperCase();
  return SYMBOL_RE.test(s) ? s : null;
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

// ── 공개 API ──────────────────────────────────────────────
export function initStockJudge() {
  const input = _el('sj-input');
  const go    = () => _lookup(input.value);
  _el('sj-go-btn')?.addEventListener('click', go);
  input?.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
  input?.addEventListener('input', _debounce(() => _suggest(input.value), 250));
  _el('sj-refresh-btn')?.addEventListener('click', () => { if (_symbol) _lookup(_symbol, { refresh: true }); });

  _loadRecent();

  // 마지막으로 본 종목을 다시 열기 (캐시가 있으면 크레딧 없이 바로 뜸)
  let last = null;
  try { last = localStorage.getItem(LAST_KEY); } catch (_) {}
  if (normalizeSymbol(last)) { input.value = last; _lookup(last); }
}

export function refreshStockJudge() {
  // 탭 재방문 때는 다시 부르지 않음 (크레딧 절약). 필요하면 '새로 받기'.
}

async function _lookup(raw, { refresh = false } = {}) {
  const sym = normalizeSymbol(raw);
  if (!sym) { _setStatus('티커 형식을 확인해 주세요 (예: NVDA, BRK.B)', 'error'); return; }
  if (_busy) return;
  _busy = true;
  const token = ++_token;
  _el('sj-go-btn').disabled = true;
  _el('sj-refresh-btn').disabled = true;
  _el('sj-input').value = sym;
  _setStatus(`${sym} 옵션체인 받는 중… (처음 조회는 10~30초 걸릴 수 있어요)`);

  try {
    // 옵션체인과 시장 기준(SPY IV·지수 국면)을 함께 받는다
    const [res, mk] = await Promise.all([
      _fetchLookup(sym, refresh),
      loadMarketContext().then(m => ({ m }), e => ({ err: e.message })),
    ]);
    if (token !== _token) return;
    const box = _el('sj-body');
    if (res.error) {
      _setStatus(res.error, 'error');
      box.style.display = 'none';
      box.innerHTML = '';
      _el('stockjudge-ts').textContent = '—';
      _symbol = null;
      return;
    }
    const body = res.body;
    _symbol = sym;
    box.style.display = '';
    renderStockJudge(box, toJudgeTicker(sym, body.spot, body.expirations), body.closes ?? null, mk.m ?? null,
      { marketError: mk.err ?? null, sourceNote: describeFreshness(body) });
    _el('stockjudge-ts').textContent = describeFreshness(body);
    _setStatus(body.stale && body.refresh_error?.error
      ? `${sym}: 새로 받지 못해 이전 결과를 보여 드립니다 — ${body.refresh_error.error}` : '', 'warn');
    _el('sj-refresh-btn').disabled = false;
    try { localStorage.setItem(LAST_KEY, sym); } catch (_) {}
    _loadRecent();
  } finally {
    _busy = false;
    _el('sj-go-btn').disabled = false;
  }
}

async function _fetchLookup(symbol, refresh) {
  const url = `${CF_API}/api/lookup/dex/${encodeURIComponent(symbol)}${refresh ? '?refresh=1' : ''}`;
  let res, body;
  try {
    res  = await fetch(url, { signal: AbortSignal.timeout(75_000) });
    body = await res.json().catch(() => null);
  } catch (e) {
    return { error: `서버 연결 실패: ${e.message}` };
  }
  if (!body?.expirations) return { error: body?.error ?? `조회 실패 (HTTP ${res.status})` };
  return { body };
}

function _setStatus(msg, kind = 'info') {
  const el = _el('sj-status');
  if (!el) return;
  el.textContent = msg;
  el.style.color = kind === 'error' ? 'var(--red)' : kind === 'warn' ? 'var(--amber)' : 'var(--text3)';
  el.style.display = msg ? '' : 'none';
}

async function _loadRecent() {
  const box = _el('sj-recent');
  if (!box) return;
  try {
    const res  = await fetch(`${CF_API}/api/lookup/recent`);
    const data = res.ok ? await res.json() : null;
    const list = (data?.symbols ?? []).map(x => x.symbol).filter(normalizeSymbol);
    box.innerHTML = list.length
      ? '<span style="font-size:13px;color:var(--text2);align-self:center">최근</span>' +
        list.map(s => `<button class="toggle-btn sj-recent-btn" data-sym="${s}"
          style="font-family:var(--mono);font-size:13px;padding:3px 10px">${s}</button>`).join('')
      : '';
    box.querySelectorAll('.sj-recent-btn').forEach(b =>
      b.addEventListener('click', () => _lookup(b.dataset.sym)));
  } catch (_) { /* 최근 목록은 없어도 됨 */ }
}

async function _suggest(q) {
  q = q.trim().toUpperCase();
  const dl = _el('sj-suggest');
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
