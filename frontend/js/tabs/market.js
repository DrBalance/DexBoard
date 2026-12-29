/**
 * market.js -- Market 탭 v2 (지수 방향성 판단)
 *
 * 핵심 변경:
 *  - 만기를 날짜 단위로 선택 (체크박스 + 가중치 입력)
 *  - Apply 버튼 → 메모리(_rawData)에서 필터/합산 → 재렌더링 (API 재호출 없음)
 *    체크·가중치는 Apply 전까지 패널 사본(_draft)에만 남고, 현재가 갱신은 반영된 선택만 쓴다
 *  - 멀티행 히트맵 (만기별 행 + 합산 행) -- Canvas 직접 렌더링
 *  - Call/Put DEX 바 차트 (Chart.js)
 *  - 전체 Strike 원본 테이블 (2개월 이내)
 *  - [BUG FIX] expirations 구조 변경 대응 (.strikes / .flip_strike)
 *  - [NEW] 만기별 Strike 히트맵 (heatmap.js renderHeatmap 재사용)
 *  - createMarketView(cfg): 같은 화면을 다른 데이터·id 접두어로 다시 쓴다
 *    (Market 탭 = 'mk' + /api/dex/spy, 조회 탭 = 'lk' + /api/lookup/dex/:symbol)
 */

import { bindToggle } from '../tabs.js';
import { CF_API } from '../config.js';
import { levelDex } from '../level-dex.js';
import { renderHeatmap, updateHeatmapSpot } from '../heatmap.js';
import { commitSelection, enabledExpiries, describeSelection } from '../expiry-select.js';
import { calculateTermStructure, renderTermStructure, renderDexTermStructure, classifyExpiry, renderVannaDistChart } from '../options-charts.js';
import { initGammaSection, refreshGammaSection, setGammaExpiries } from '../gamma-section.js';
import { initScenarioSection, refreshScenarioSection } from '../scenario-section.js';

const WORKER_URL = CF_API;

// ── 색상 상수 ──────────────────────────────────────────────
const C_CALL   = { r: 63,  g: 185, b: 80  };
const C_PUT    = { r: 248, g: 81,  b: 73  };
const C_SPOT   = 'rgba(210,153,34,0.9)';
const C_BORDER = 'rgba(255,255,255,0.06)';

const ROW_COLORS = [
  '#58a6ff','#3fb950','#d29922','#bc64dc',
  '#f0883e','#2dd4bf','#a78bfa','#fb8f44',
  '#39d353','#ff6b6b',
];

// ── 공개 API ──────────────────────────────────────────────
/**
 * createMarketView(cfg) → { init, refresh, load }
 *   prefix         DOM id 접두어 ('mk' → mk-dex, mk-heatmap-canvas …)
 *   tsId           갱신 시각 표시 id
 *   symbolToggleId 종목 토글 그룹 id (없으면 null)
 *   defaultSymbol  처음 보여 줄 종목 (null이면 load(sym) 전까지 비워 둠)
 *   fetchData(sym, opts) → { data:{expirations, updated_at}, spot, secondText, tsText? } | { error }
 *   pollMs         자동 갱신 주기 (0이면 없음)
 *   termMode       renderDexTermStructure mode ('index' | 'stock')
 *   nearWindow(spot)  Flip 탐색 범위 (행사가 ±)
 *   levelTol(spot)    Key Level 해석 임계값 { wall, flip }
 *   shortLabel / shortExpiry(expirations, todayStr)  Key Level 비교 기준 만기 (0DTE 등)
 *   gamma          true면 'mk-gamma'에 SPX 감마 분석 섹션을 그린다 (Market 탭만).
 *                  행사가별 감마는 SPY일 때 반영된 만기 선택을 따른다
 */
export function createMarketView(cfg) {
  const P = cfg.prefix;

  // ── 상태 ──────────────────────────────────────────────────
  let _rawData          = null;
  let _spot             = 0;
  let _symbol           = cfg.defaultSymbol ?? null;
  let _expiryConfig     = {};     // 화면에 반영된 만기 선택 (Apply 뒤)
  let _draft            = {};     // 패널에서 고치는 중인 만기 선택
  let _pollTimer        = null;
  let _selectedExpiry   = null;   // 만기별 히트맵에서 선택된 만기
  let _loadToken        = 0;
  let _keepScroll       = false;  // 현재가만 바뀔 때 히트맵 스크롤 위치 유지

  function init() {
    if (cfg.symbolToggleId) {
      bindToggle(cfg.symbolToggleId, (sym) => {
        _symbol = sym;
        _el('mk-chart-title').textContent = sym;
        _load();
      });
    }

    _el('mk-apply-btn')?.addEventListener('click', _onApply);
    _el('mk-select-all-btn')?.addEventListener('click', () => _setAllEnabled(true));
    _el('mk-deselect-btn')?.addEventListener('click', () => _setAllEnabled(false));
    _el('mk-reset-btn')?.addEventListener('click', _resetWeights);

    if (cfg.gamma) initGammaSection(_el('mk-gamma'));
    if (cfg.gamma) initScenarioSection(_el('mk-scenario'));
    if (_symbol) _load();
    if (cfg.pollMs) _pollTimer = setInterval(() => { if (_symbol) _load(); }, cfg.pollMs);
  }

  function refresh() {
    if (_symbol) _load();
    if (cfg.gamma) refreshGammaSection();
    if (cfg.gamma) refreshScenarioSection();
  }

  // SPX 감마 분석의 행사가별 감마가 따라갈 만기 (SPY 만기 선택일 때만)
  function _syncGamma() {
    if (cfg.gamma && _symbol === 'SPY') setGammaExpiries(enabledExpiries(_expiryConfig));
    if (cfg.onExpiriesApplied && _symbol) cfg.onExpiriesApplied(enabledExpiries(_expiryConfig));
  }

  // 다른 종목으로 바꿔 불러오기 (조회 탭)
  function load(symbol, opts = {}) {
    if (symbol && symbol !== _symbol) {
      _symbol = symbol;
      _expiryConfig = {};
      _draft = {};
      _selectedExpiry = null;
    }
    return _load(opts);
  }

  // 현재가만 새 값으로 (옵션 데이터는 그대로). 바뀌었으면 true
  function setSpot(price) {
    const p = Number(price);
    if (!_rawData || !(p > 0)) return false;
    if (Math.abs(p - _spot) < 0.005) return false;
    _spot = p;
    _el('mk-spy').textContent = `$${p.toFixed(2)}`;
    _keepScroll = true;
    try { _apply(); } finally { _keepScroll = false; }
    updateHeatmapSpot(_id('mk-expiry-heatmap'), p);
    return true;
  }

  // ── 데이터 로딩 ───────────────────────────────────────────
  // 성공하면 true, 실패하면 오류 문구를 돌려준다
  async function _load(opts = {}) {
    const token = ++_loadToken;
    const sym   = _symbol;
    try {
      const res = await cfg.fetchData(sym, opts);
      if (token !== _loadToken) return false;   // 그사이 다른 종목을 불렀으면 버림

      const dexData = res?.data;
      if (res?.error || !dexData?.expirations) {
        _showError(res?.error ?? '데이터 없음');
        return res?.error ?? '데이터 없음';
      }

      _rawData = dexData;
      _spot    = parseFloat(res.spot ?? 0) || 0;

      _el('mk-chart-title') && (_el('mk-chart-title').textContent = sym);
      _el('mk-spy').textContent = _spot ? `$${_spot.toFixed(2)}` : '--';
      _el('mk-vix').textContent = res.secondText ?? '--';

      const tsEl = document.getElementById(cfg.tsId);
      if (tsEl) {
        if (res.tsText != null) tsEl.textContent = res.tsText;
        else if (dexData.updated_at) {
          const t = new Date(dexData.updated_at);
          tsEl.textContent = t.toLocaleTimeString('ko-KR', { timeZone: 'America/New_York' }) + ' ET';
        }
      }

      _initExpiryConfig(dexData.expirations);
      _renderExpiryPanel();
      _renderRawTable(dexData.expirations);
      _renderExpiryHeatmapPanel(dexData.expirations);
      _apply();
      _syncGamma();
      return true;

    } catch (err) {
      console.error(`[${P}] 로딩 실패:`, err);
      _showError(err.message);
      return err.message;
    }
  }

  // ── 만기 Config 초기화 ────────────────────────────────────
  function _initExpiryConfig(expirations) {
    const existing = Object.keys(_expiryConfig);

    Object.keys(expirations).forEach((expiry, i) => {
      if (_expiryConfig[expiry]) return;
      const dte = _calcDTE(expiry, new Date());
      _expiryConfig[expiry] = {
        enabled: dte <= 60,
        weight:  1.0,
        dte,
        color: ROW_COLORS[i % ROW_COLORS.length],
      };
    });

    existing.forEach(e => {
      if (!expirations[e]) delete _expiryConfig[e];
    });

    // 패널 쪽 사본: 새 만기만 더하고, 고치던 값은 그대로 둔다
    Object.keys(_draft).forEach(e => { if (!_expiryConfig[e]) delete _draft[e]; });
    Object.entries(_expiryConfig).forEach(([e, c]) => {
      if (!_draft[e]) _draft[e] = { ...c };
    });
  }

  // ── 만기 선택 패널 렌더링 ─────────────────────────────────
  function _renderExpiryPanel() {
    const container = _el('mk-expiry-panel');
    if (!container) return;

    const sorted = Object.entries(_draft)
      .sort(([a], [b]) => a.localeCompare(b));

    container.innerHTML = sorted.map(([expiry, cfg]) => {
      const dteStr = cfg.dte === 0 ? '0DTE' : `${cfg.dte}d`;
      return `
        <div class="mk-expiry-row" style="display:flex;align-items:center;gap:8px;padding:4px 0">
          <input type="checkbox" class="mk-chk" data-expiry="${expiry}"
            ${cfg.enabled ? 'checked' : ''} style="cursor:pointer">
          <span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${cfg.color};flex-shrink:0"></span>
          <span style="font-family:var(--mono);font-size:12px;color:var(--text1);width:52px">${expiry.slice(5)}</span>
          <span style="font-size:11px;color:var(--text3);width:44px">(${dteStr})</span>
          <span style="font-size:11px;color:var(--text3)">×</span>
          <input type="number" class="mk-weight-input" data-expiry="${expiry}"
            value="${cfg.weight}" min="0" max="5" step="0.1"
            ${cfg.enabled ? '' : 'disabled'}
            style="width:52px;font-family:var(--mono);font-size:12px;
                   background:var(--bg3);border:1px solid var(--border);
                   border-radius:4px;color:var(--text1);padding:2px 4px;
                   opacity:${cfg.enabled ? 1 : 0.4}">
        </div>
      `;
    }).join('');

    container.querySelectorAll('.mk-chk').forEach(chk => {
      chk.addEventListener('change', (e) => {
        const exp = e.target.dataset.expiry;
        _draft[exp].enabled = e.target.checked;
        const inp = container.querySelector(`.mk-weight-input[data-expiry="${exp}"]`);
        if (inp) {
          inp.disabled = !e.target.checked;
          inp.style.opacity = e.target.checked ? 1 : 0.4;
        }
        _renderApplyStatus();
      });
    });

    container.querySelectorAll('.mk-weight-input').forEach(inp => {
      inp.addEventListener('input', (e) => {
        const exp = e.target.dataset.expiry;
        const val = parseFloat(e.target.value);
        if (!isNaN(val) && val >= 0) _draft[exp].weight = val;
        _renderApplyStatus();
      });
    });
    _renderApplyStatus();
  }

  // 패널 위 한 줄: 반영된 만기 수, 또는 Apply가 아직이라는 안내
  function _renderApplyStatus() {
    const el = _el('mk-apply-status');
    if (el) el.textContent = describeSelection(_draft, _expiryConfig);
  }

  // Apply 버튼: 패널에서 고친 선택을 반영하고 선택만기에 걸린 화면을 모두 다시 그린다
  function _onApply() {
    commitSelection(_draft, _expiryConfig);
    _apply();
    if (_rawData) _renderExpiryHeatmapPanel(_rawData.expirations);
    _renderApplyStatus();
    _syncGamma();
  }

  // ── Apply ─────────────────────────────────────────────────
  function _apply() {
    if (!_rawData) return;
    const weighted = _buildWeighted(_rawData.expirations);
    _renderMetrics(weighted);
    _renderHeatmap(_rawData.expirations, weighted);
    _renderExpiryEM(weighted);
    _renderSPYTermStructure(_rawData.expirations);
    _renderKeyLevelTable(weighted, _rawData.expirations);
  }

  // ── 가중합산 계산 ─────────────────────────────────────────
  // [BUG FIX] expirations[expiry]가 { strikes, flip_strike } 객체로 변경됨
  function _buildWeighted(expirations) {
    const strikeMap = {};

    for (const [expiry, expiryData] of Object.entries(expirations)) {
      const cfg = _expiryConfig[expiry];
      if (!cfg?.enabled) continue;
      const w = cfg.weight;

      // .strikes 배열 추출 (구조 변경 대응)
      const strikes = Array.isArray(expiryData) ? expiryData : (expiryData.strikes ?? []);

      for (const s of strikes) {
        if (!strikeMap[s.strike]) {
          strikeMap[s.strike] = {
            strike: s.strike,
            dex: 0,                              // 실제 델타 합 (Total DEX용)
            callDex: 0, putDex: 0, netDex: 0,    // 레벨 지표 (벽·플립·히트맵용)
            gex: 0, vanna: 0, charm: 0,
          };
        }
        const e = strikeMap[s.strike];
        const lv = levelDex(s);
        e.dex     += (s.dex ?? 0) * w;
        e.callDex += lv > 0 ? lv * w : 0;
        e.putDex  += lv < 0 ? lv * w : 0;
        e.netDex  += lv * w;
        e.gex     += s.gex   * w;
        e.vanna   += s.vanna * w;
        e.charm   += s.charm * w;
      }
    }

    return Object.values(strikeMap).sort((a, b) => a.strike - b.strike);
  }

  // ── 메트릭 카드 ───────────────────────────────────────────
  function _renderMetrics(weighted) {
    const spot     = _spot;
    const totalDex = weighted.reduce((a, s) => a + s.dex, 0);
    _el('mk-dex').textContent = _fmtM(totalDex);
    _el('mk-dex').className   = 'metric-value ' + (totalDex >= 0 ? 'up' : 'down');

    const above = weighted.filter(s => s.strike > spot);
    const below = weighted.filter(s => s.strike <= spot);
    const near  = weighted.filter(s => Math.abs(s.strike - spot) <= cfg.nearWindow(spot));

    const callWall = above.length ? above.reduce((a, b) => a.callDex > b.callDex ? a : b) : null;
    const putWall  = below.length ? below.reduce((a, b) => Math.abs(a.putDex) > Math.abs(b.putDex) ? a : b) : null;

    let flipZone = null;
    for (let i = 0; i < near.length - 1; i++) {
      if ((near[i].netDex >= 0 && near[i+1].netDex < 0) ||
          (near[i].netDex < 0  && near[i+1].netDex >= 0)) {
        flipZone = near[i].netDex >= 0 ? near[i].strike : near[i+1].strike;
        break;
      }
    }

    _el('mk-call-wall').textContent = callWall ? `$${callWall.strike}` : '--';
    _el('mk-put-wall').textContent  = putWall  ? `$${putWall.strike}`  : '--';
    _el('mk-flip').textContent      = flipZone  ? `$${flipZone}`        : '--';
  }

  // ── 만기별 키레벨 추출 헬퍼 ──────────────────────────────
  function _extractKeyLevels({ strikes, flip_strike }, spot) {
    const above = strikes.filter(s => levelDex(s) > 0 && s.strike > (spot || 0));
    const M     = above.length ? above.reduce((a, b) => levelDex(a) > levelDex(b) ? a : b) : null;

    const below = strikes.filter(s => levelDex(s) < 0 && s.strike <= (spot || Infinity));
    const m     = below.length ? below.reduce((a, b) => Math.abs(levelDex(a)) > Math.abs(levelDex(b)) ? a : b) : null;

    const G = flip_strike ?? null;

    return {
      M: M?.strike ?? null,
      m: m?.strike ?? null,
      G,
    };
  }

  // ── 멀티행 히트맵 (Canvas) -- M/m/G 마커 포함 ─────────────
  // sticky 라벨 div + 스크롤 Canvas 분리 구조
  function _renderHeatmap(expirations, weighted) {
    const container = _el('mk-heatmap-canvas');
    if (!container) return;

    const spot = _spot;

    const allStrikes = [...new Set(
      Object.values(expirations)
        .flatMap(e => Array.isArray(e) ? e : (e.strikes ?? []))
        .map(s => s.strike)
    )].sort((a, b) => a - b);

    if (!allStrikes.length) return;
    const labelStep = _labelStep(allStrikes);

    const enabledExpiries = Object.entries(_expiryConfig)
      .filter(([, cfg]) => cfg.enabled)
      .sort(([a], [b]) => a.localeCompare(b));

    if (!enabledExpiries.length) {
      container.innerHTML = '<div style="color:var(--text3);font-size:12px;padding:8px">선택된 만기가 없어요</div>';
      return;
    }

    // ── 레이아웃 상수 ──────────────────────────────────────
    const ROW_H    = 28;
    const LABEL_W  = 72;   // sticky 라벨 div 너비
    const CELL_W   = 28;
    const HEADER_H = 22;
    const SUM_H    = 32;
    const LEGEND_H = 18;

    const rows      = enabledExpiries.length;
    const canvasW   = allStrikes.length * CELL_W;
    const canvasH   = HEADER_H + rows * ROW_H + SUM_H + LEGEND_H + 10;
    const labelH    = canvasH;

    const spotCol = spot ? allStrikes.findIndex(s => s >= spot) : -1;

    // ── 최대값 계산 ────────────────────────────────────────
    const maxVal = Math.max(
      ...Object.values(expirations)
        .flatMap(e => Array.isArray(e) ? e : (e.strikes ?? []))
        .map(s => Math.abs(levelDex(s))),
      1
    );
    const maxSum = Math.max(...weighted.map(s => Math.abs(s.netDex)), 1);

    // ── 색상 상수 ──────────────────────────────────────────
    const C_M = `rgb(${C_CALL.r},${C_CALL.g},${C_CALL.b})`;
    const C_m = `rgb(${C_PUT.r},${C_PUT.g},${C_PUT.b})`;
    const C_G = 'rgb(139,92,246)';

    // ── 마커 그리기 헬퍼 ───────────────────────────────────
    function drawMarker(ctx, x, y, cellW, cellH, hasM, hasm, hasG) {
      if (!hasM && !hasm && !hasG) return;
      const x1 = x + 1, y1 = y + 1, w = cellW - 2, h = cellH - 2;

      // ① 사선 (클리핑)
      ctx.save();
      ctx.beginPath(); ctx.rect(x1, y1, w, h); ctx.clip();
      if ((hasM && hasG) || (hasm && hasG && !hasM)) {
        ctx.strokeStyle = C_G; ctx.lineWidth = 1.5; ctx.setLineDash([]);
        ctx.beginPath(); ctx.moveTo(x1, y1+h); ctx.lineTo(x1+w, y1); ctx.stroke();
      }
      if (hasM && hasm && !hasG) {
        ctx.strokeStyle = C_m; ctx.lineWidth = 1.5; ctx.setLineDash([]);
        ctx.beginPath(); ctx.moveTo(x1, y1+h); ctx.lineTo(x1+w, y1); ctx.stroke();
      }
      if (hasM && hasm && hasG) {
        ctx.strokeStyle = C_m; ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.moveTo(x1, y1+h); ctx.lineTo(x1+w, y1); ctx.stroke();
        ctx.strokeStyle = C_G;
        ctx.beginPath(); ctx.moveTo(x1+w, y1+h); ctx.lineTo(x1, y1); ctx.stroke();
      }
      ctx.restore();

      // ② 테두리 분할
      ctx.lineWidth = 1.8; ctx.setLineDash([]);
      const cnt = [hasM, hasm, hasG].filter(Boolean).length;
      if (cnt === 1) {
        ctx.strokeStyle = hasM ? C_M : hasm ? C_m : C_G;
        ctx.strokeRect(x1, y1, w, h);
      } else {
        let cA, cB;
        if (hasM && hasG && !hasm)       { cA = C_M; cB = C_G; }
        else if (hasm && hasG && !hasM)  { cA = C_m; cB = C_G; }
        else if (hasM && hasm && !hasG)  { cA = C_M; cB = C_m; }
        else                              { cA = C_M; cB = C_m; }
        ctx.strokeStyle = cA;
        ctx.beginPath(); ctx.moveTo(x1+w,y1); ctx.lineTo(x1,y1); ctx.lineTo(x1,y1+h); ctx.stroke();
        ctx.strokeStyle = cB;
        ctx.beginPath(); ctx.moveTo(x1,y1+h); ctx.lineTo(x1+w,y1+h); ctx.lineTo(x1+w,y1); ctx.stroke();
      }

      // ③ 라벨
      const label = [hasM?'M':'', hasm?'m':'', hasG?'G':''].filter(Boolean).join('');
      ctx.fillStyle = '#fff';
      ctx.font = `bold ${label.length >= 3 ? 7 : 8}px monospace`;
      ctx.textAlign = 'right';
      ctx.fillText(label, x1+w-1, y1+9);
    }

    // ── sticky 라벨 Canvas ─────────────────────────────────
    const lblCanvas = document.createElement('canvas');
    lblCanvas.width  = LABEL_W;
    lblCanvas.height = labelH;
    lblCanvas.style.cssText = `
      display:block;flex-shrink:0;
      width:${LABEL_W}px;height:${labelH}px;
      position:sticky;left:0;z-index:2;`;

    const lctx = lblCanvas.getContext('2d');
    lctx.fillStyle = '#0d1117';
    lctx.fillRect(0, 0, LABEL_W, labelH);

    // 헤더 빈칸
    // 만기별 라벨
    enabledExpiries.forEach(([expiry, cfg], rowIdx) => {
      const y = HEADER_H + rowIdx * ROW_H;
      lctx.fillStyle = cfg.color;
      lctx.font = '15px monospace';
      lctx.textAlign = 'right';
      lctx.fillText(expiry.slice(5), LABEL_W - 4, y + ROW_H/2 + 3);
      lctx.fillStyle = '#aaa';
      lctx.font = '12px monospace';
      lctx.fillText(cfg.dte === 0 ? '0DTE' : `${cfg.dte}d`, LABEL_W - 4, y + ROW_H/2 + 16);
    });

    // 구분선
    const sumY = HEADER_H + rows * ROW_H + 4;
    lctx.strokeStyle = 'rgba(255,255,255,0.12)';
    lctx.lineWidth = 1; lctx.setLineDash([]);
    lctx.beginPath(); lctx.moveTo(0, sumY-4); lctx.lineTo(LABEL_W, sumY-4); lctx.stroke();

    // 합산 라벨
    lctx.fillStyle = '#fff';
    lctx.font = '15px monospace';
    lctx.textAlign = 'right';
    lctx.fillText('합산', LABEL_W - 4, sumY + SUM_H/2 + 4);

    // ── 데이터 Canvas (스크롤) ─────────────────────────────
    const dataCanvas = document.createElement('canvas');
    dataCanvas.width  = canvasW;
    dataCanvas.height = canvasH;
    dataCanvas.style.cssText = `display:block;width:${canvasW}px;height:${canvasH}px;`;

    const ctx = dataCanvas.getContext('2d');
    ctx.fillStyle = '#0d1117';
    ctx.fillRect(0, 0, canvasW, canvasH);

    // 스트라이크 헤더
    ctx.font = '13px monospace'; ctx.textAlign = 'center';
    allStrikes.forEach((strike, i) => {
      const x = i * CELL_W + CELL_W / 2;
      const isSpot = i === spotCol;
      const onStep = _onStep(strike, labelStep);
      ctx.fillStyle = isSpot ? C_SPOT : (onStep ? '#ffffff' : 'transparent');
      if (isSpot || onStep) ctx.fillText(`${strike}`, x, HEADER_H - 5);
    });

    // 만기별 행
    enabledExpiries.forEach(([expiry, cfg], rowIdx) => {
      const expiryData = expirations[expiry] ?? {};
      const rawStrikes = Array.isArray(expiryData) ? expiryData : (expiryData.strikes ?? []);
      const flipStrike = Array.isArray(expiryData) ? null : (expiryData.flip_strike ?? null);
      const strikeMap  = {};
      rawStrikes.forEach(s => { strikeMap[s.strike] = s; });
      const kl = _extractKeyLevels({ strikes: rawStrikes, flip_strike: flipStrike }, spot);
      const y  = HEADER_H + rowIdx * ROW_H;

      allStrikes.forEach((strike, i) => {
        const x = i * CELL_W;
        const s = strikeMap[strike];
        ctx.fillStyle = C_BORDER;
        ctx.fillRect(x+1, y+2, CELL_W-2, ROW_H-4);
        if (s) {
          const dex = levelDex(s) * cfg.weight;
          const intensity = Math.min(Math.abs(dex) / maxVal, 1);
          const c = dex >= 0 ? C_CALL : C_PUT;
          ctx.fillStyle = `rgba(${c.r},${c.g},${c.b},${(intensity*0.8+0.1).toFixed(2)})`;
          ctx.fillRect(x+1, y+2, CELL_W-2, ROW_H-4);
        }
        drawMarker(ctx, x, y+2, CELL_W, ROW_H-4,
          strike===kl.M, strike===kl.m, strike===kl.G);
      });
    });

    // 구분선
    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    ctx.lineWidth = 1; ctx.setLineDash([]);
    ctx.beginPath(); ctx.moveTo(0, sumY-4); ctx.lineTo(canvasW, sumY-4); ctx.stroke();

    // 합산 행
    const weightedAsRaw = weighted.map(s => ({ strike: s.strike, level_dex: s.netDex }));
    const sumKl = _extractKeyLevels({ strikes: weightedAsRaw, flip_strike: null }, spot);
    ctx.fillStyle = 'rgba(255,255,255,0.03)';
    ctx.fillRect(0, sumY, canvasW, SUM_H);

    allStrikes.forEach((strike, i) => {
      const x = i * CELL_W;
      const s = weighted.find(w => w.strike === strike);
      ctx.fillStyle = C_BORDER;
      ctx.fillRect(x+1, sumY+2, CELL_W-2, SUM_H-4);
      if (s && s.netDex !== 0) {
        const intensity = Math.min(Math.abs(s.netDex) / maxSum, 1);
        const c = s.netDex >= 0 ? C_CALL : C_PUT;
        ctx.fillStyle = `rgba(${c.r},${c.g},${c.b},${(intensity*0.9+0.1).toFixed(2)})`;
        ctx.fillRect(x+1, sumY+2, CELL_W-2, SUM_H-4);
      }
      drawMarker(ctx, x, sumY+2, CELL_W, SUM_H-4,
        strike===sumKl.M, strike===sumKl.m, strike===sumKl.G);
    });

    // 범례
    const legY = sumY + SUM_H + 6;
    const legItems = [
      { label: 'M = Call Wall', color: C_M },
      { label: 'm = Put Wall', color: C_m },
      { label: 'G = GEX Flip', color: C_G },
      { label: '사선 = 레벨 겹침', color: '#8b949e' },
    ];
    let legX = 4;
    ctx.font = '9px monospace'; ctx.textAlign = 'left';
    legItems.forEach(({ label, color }) => {
      ctx.strokeStyle = color; ctx.lineWidth = 1.5; ctx.setLineDash([]);
      ctx.strokeRect(legX, legY+2, 10, 10);
      ctx.fillStyle = color;
      ctx.fillText(label, legX+14, legY+11);
      legX += label.length * 6 + 24;
    });

    // Spot 실선 (z-order 최상위)
    if (spot && spotCol >= 0) {
      const sx = spotCol * CELL_W;
      const mx = sx + CELL_W / 2;
      ctx.save();
      ctx.strokeStyle = C_SPOT; ctx.lineWidth = 1.5;
      ctx.setLineDash([]); ctx.globalAlpha = 0.85;
      ctx.beginPath(); ctx.moveTo(sx, HEADER_H); ctx.lineTo(sx, sumY+SUM_H); ctx.stroke();
      ctx.globalAlpha = 1; ctx.restore();

      ctx.fillStyle = C_SPOT;
      ctx.beginPath();
      ctx.moveTo(mx, sumY-2); ctx.lineTo(mx-5, sumY-9); ctx.lineTo(mx+5, sumY-9);
      ctx.closePath(); ctx.fill();
      ctx.font = '13px monospace'; ctx.textAlign = 'center';
      ctx.fillText(`$${spot >= 100 ? spot.toFixed(0) : spot.toFixed(2)}`, mx, sumY-11);
    }

    // ── DOM 조립 ───────────────────────────────────────────
    // container(mk-heatmap-canvas)를 flex row로 사용
    // 왼쪽: sticky 라벨 canvas / 오른쪽: 스크롤 data canvas
    const scrollDiv = document.createElement('div');
    scrollDiv.style.cssText = `
      overflow-x:auto;overflow-y:hidden;
      -webkit-overflow-scrolling:touch;
      flex:1;min-width:0;`;

    scrollDiv.appendChild(dataCanvas);

    // 현재가만 바뀐 다시 그리기면 사용자가 옮겨 둔 스크롤을 그대로 둔다
    const prevScroll = _keepScroll ? container.lastElementChild?.scrollLeft : null;

    container.innerHTML = '';
    container.style.cssText = `
      display:flex;flex-direction:row;align-items:stretch;
      border-top:1px solid var(--border);
      border-bottom:1px solid var(--border);`;
    container.appendChild(lblCanvas);
    container.appendChild(scrollDiv);

    // 범례 div (기존 것 제거 후 재생성)
    const legId = _id('mk-heatmap-legend');
    document.getElementById(legId)?.remove();
    const legDiv = document.createElement('div');
    legDiv.id = legId;
    legDiv.style.cssText = 'padding:4px 8px 0;display:flex;justify-content:space-between;font-size:10px;color:var(--text3)';
    legDiv.innerHTML = '<span>■ 녹색: 딜러 매수 헤지 &nbsp;■ 빨간색: 딜러 매도 헤지</span><span>색상 농도 = 헤징 압력 강도</span>';

    // container의 부모에 범례 추가 (container 다음)
    container.parentElement?.insertBefore(legDiv, container.nextSibling);

    // spot 중앙 스크롤 + 드래그 스크롤
    if (prevScroll != null) {
      scrollDiv.scrollLeft = prevScroll;
    } else if (spotCol >= 0) {
      const scrollTarget = spotCol * CELL_W - scrollDiv.clientWidth / 2 + CELL_W / 2;
      scrollDiv.scrollLeft = Math.max(0, scrollTarget);
    }
    if (!scrollDiv._dragScrollBound) {
      _attachDragScroll(scrollDiv);
      scrollDiv._dragScrollBound = true;
    }
  }

  // ── Chart.js 바 차트 ──────────────────────────────────────


  // ── SPY Term Structure (DEX 버블 차트) ───────────────────
  function _renderSPYTermStructure(expirations) {
    const el = _el('mk-term-structure');
    if (!el) return;

    // expirations 객체 → expiryRows 정규화
    // expirations[expiry] = { strikes: [...], dte, atm_iv, ... }
    const now = new Date();
    const expiryRows = Object.entries(expirations)
      .map(([expiry_date, data]) => {
        const d       = Array.isArray(data) ? {} : data;
        const strikes = Array.isArray(data) ? data : (data?.strikes ?? []);

        // dte: KV 저장값 우선, null이면 현재 시각 기준 직접 계산
        const dte = d.dte != null ? d.dte : _calcDTE(expiry_date, now);

        // 만기 지난 항목 제외 (dte < 0) + 90일 초과 제외
        if (dte < 0 || dte > 90) return null;

        // 만기별 총 DEX = strike별 dex 합산
        const totalDex = strikes.reduce((acc, s) => acc + (s.dex ?? 0), 0);

        const allExpiries = Object.keys(expirations);
        return {
          expiry_date,
          dte,
          dex:         totalDex,
          atm_iv:      d.atm_iv      ?? null,
          otm_call_iv: d.otm_call_iv ?? null,
          otm_put_iv:  d.otm_put_iv  ?? null,
          call_oi:     strikes.reduce((a, s) => a + (s.callOI ?? s.call_oi ?? 0), 0),
          put_oi:      strikes.reduce((a, s) => a + (s.putOI  ?? s.put_oi  ?? 0), 0),
          expiry_type: d.expiry_type ?? classifyExpiry(expiry_date, allExpiries),
        };
      })
      .filter(Boolean)
      .sort((a, b) => a.dte - b.dte);

    renderDexTermStructure(expiryRows, {
      mode:   cfg.termMode ?? 'index',
      maxDTE: 90,
      el,
    });
  }

  // ── 합산 데이터 EM 차트 ───────────────────────────────────
  let _expiryEmInst = null;
  let _expiryEmSym  = null;   // 줌을 이어 쓸 종목 (종목이 바뀌면 줌을 새로 잡는다)

  function _renderExpiryEM(weighted) {
    const el = _el('mk-expiry-em');
    if (!el) return;

    const spot = _spot;
    if (!weighted?.length || !spot) {
      _expiryEmInst?.detach();
      _expiryEmInst = null;
      el.innerHTML = '<div style="padding:12px;color:var(--text3);font-size:12px">데이터 없음</div>';
      return;
    }

    // weighted 배열을 renderVannaDistChart 형식으로 변환
    // netDex → level_dex, vanna/gex는 이미 동일 필드명
    const strikes = weighted.map(s => ({
      strike: s.strike,
      level_dex: s.netDex,
      vanna:  s.vanna,
      gex:    s.gex,
      avg_iv: null,   // 합산에는 없음 → 폴백 미사용
    }));

    // zoom 상태 유지 (같은 종목일 때만)
    const sameSymbol = _expiryEmSym === _symbol;
    const prevZoom = sameSymbol ? (_expiryEmInst?._zoomRef ?? null) : null;
    _expiryEmInst?.detach();
    _expiryEmSym = _symbol;

    _expiryEmInst = renderVannaDistChart(el, strikes, spot, {
      mode:      'combined',
      vixDir:    'neutral',
      dte:       1,
      label:     '합산 만기 EM · Vanna 기반',
      zoomState: prevZoom,
      sameSymbol,
    });
  }

  // ── Key Level Tracker ─────────────────────────────────────
  // [BUG FIX] .strikes 추출 일관화
  function _renderKeyLevelTable(weighted, expirations) {
    const tbody = _el('mk-keylevel-tbody');
    if (!tbody) return;

    const spot     = _spot;
    const todayStr = _fmtDate(new Date());

    // [BUG FIX] .strikes 추출
    const dte0Raw  = expirations[cfg.shortExpiry ? cfg.shortExpiry(expirations, todayStr) : todayStr];
    const dte0Arr  = Array.isArray(dte0Raw)
      ? dte0Raw
      : (dte0Raw?.strikes ?? []);
    const dte0 = dte0Arr.map(s => {
      const lv = levelDex(s);
      return { strike: s.strike, callDex: lv > 0 ? lv : 0, putDex: lv < 0 ? lv : 0, netDex: lv };
    });

    const _extract = (strikes) => {
      const above = strikes.filter(s => s.strike > spot);
      const below = strikes.filter(s => s.strike <= spot);
      const near  = strikes.filter(s => Math.abs(s.strike - spot) <= cfg.nearWindow(spot));
      const callWall = above.length ? above.reduce((a, b) => a.callDex > b.callDex ? a : b) : null;
      const putWall  = below.length ? below.reduce((a, b) => Math.abs(a.putDex) > Math.abs(b.putDex) ? a : b) : null;
      let flip = null;
      for (let i = 0; i < near.length - 1; i++) {
        if ((near[i].netDex >= 0 && near[i+1].netDex < 0) ||
            (near[i].netDex < 0  && near[i+1].netDex >= 0)) {
          flip = near[i].netDex >= 0 ? near[i].strike : near[i+1].strike;
          break;
        }
      }
      return { callWall: callWall?.strike, putWall: putWall?.strike, flip };
    };

    const lv0   = _extract(dte0);
    const tol   = cfg.levelTol ? cfg.levelTol(spot) : { wall: 2, flip: 1 };
    const SL    = cfg.shortLabel ?? '0DTE';
    const lvAll = _extract(weighted);

    const rows = [
      { name: 'Call Wall', v0: lv0.callWall, vAll: lvAll.callWall,
        interp: (v0, vAll) => {
          if (!v0 || !vAll) return '--';
          const d = vAll - v0;
          if (d > tol.wall)  return `선택만기 ${_pt(d)}pt 위 → 숨겨진 상승 압력`;
          if (d < -tol.wall) return `선택만기 ${_pt(Math.abs(d))}pt 아래 → 저항 더 가까움`;
          return `${SL}·선택만기 일치 → 신뢰도 높은 저항`;
        }},
      { name: 'Put Wall', v0: lv0.putWall, vAll: lvAll.putWall,
        interp: (v0, vAll) => {
          if (!v0 || !vAll) return '--';
          const d = vAll - v0;
          if (d < -tol.wall) return `선택만기 ${_pt(Math.abs(d))}pt 아래 → 더 강한 지지`;
          if (d > tol.wall)  return `선택만기 ${_pt(d)}pt 위 → 지지 약화 가능`;
          return `${SL}·선택만기 일치 → 신뢰도 높은 지지`;
        }},
      { name: 'Flip Zone', v0: lv0.flip, vAll: lvAll.flip,
        interp: (v0, vAll) => {
          if (!v0 || !vAll) return '--';
          const d = vAll - v0;
          if (Math.abs(d) <= tol.flip) return `${SL}·선택만기 Flip 일치 → 핵심 레벨`;
          if (d > 0) return `선택만기 Flip ${_pt(d)}pt 위 → 딜러 중립선 상방`;
          return `선택만기 Flip ${_pt(Math.abs(d))}pt 아래 → 딜러 중립선 하방`;
        }},
    ];

    tbody.innerHTML = rows.map(r => {
      const v0Str   = r.v0   ? `$${r.v0}`   : '--';
      const vAllStr = r.vAll ? `$${r.vAll}` : '--';
      const diff    = (r.v0 && r.vAll) ? r.vAll - r.v0 : null;
      const diffStr = diff !== null
        ? `<span style="color:${diff > 0 ? 'var(--green)' : diff < 0 ? 'var(--red)' : 'var(--text3)'}">
             ${diff > 0 ? '+' : ''}${_pt(diff)}pt</span>`
        : '--';
      return `<tr>
        <td style="font-weight:500">${r.name}</td>
        <td style="color:var(--green);font-family:var(--mono)">${v0Str}</td>
        <td style="color:var(--blue);font-family:var(--mono)">${vAllStr}</td>
        <td>${diffStr}</td>
        <td style="font-size:11px;color:var(--text3)">${r.interp(r.v0, r.vAll)}</td>
      </tr>`;
    }).join('');
  }

  // ── 전체 Strike 원본 테이블 (2개월 이내) ─────────────────
  // [BUG FIX] .strikes 추출 일관화
  function _renderRawTable(expirations) {
    const tbody = _el('mk-raw-tbody');
    if (!tbody) return;

    const today = new Date();
    const rows  = [];

    Object.entries(expirations)
      .sort(([a], [b]) => a.localeCompare(b))
      .forEach(([expiry, expiryData]) => {
        const dte = _calcDTE(expiry, today);
        if (dte > 60) return;
        const cfg = _expiryConfig[expiry];
        // [BUG FIX] .strikes 추출
        const strikes = Array.isArray(expiryData) ? expiryData : (expiryData.strikes ?? []);
        strikes.forEach(s => rows.push({
          expiry, dte, strike: s.strike,
          dex: s.dex, gex: s.gex, vanna: s.vanna, charm: s.charm,
          color: cfg?.color ?? '#666',
        }));
      });

    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="7"><div class="empty">데이터 없음</div></td></tr>';
      return;
    }

    const maxAbsDex = Math.max(...rows.map(r => Math.abs(r.dex)), 1);

    tbody.innerHTML = rows.map(r => {
      const pct = Math.abs(r.dex) / maxAbsDex;
      const bg  = r.dex >= 0
        ? `rgba(${C_CALL.r},${C_CALL.g},${C_CALL.b},${(pct * 0.22).toFixed(2)})`
        : `rgba(${C_PUT.r},${C_PUT.g},${C_PUT.b},${(pct * 0.22).toFixed(2)})`;
      return `<tr style="background:${bg}">
        <td style="font-family:var(--mono)">
          <span style="display:inline-block;width:6px;height:6px;border-radius:50%;
            background:${r.color};margin-right:5px;vertical-align:middle"></span>${r.expiry.slice(5)}
        </td>
        <td style="font-family:var(--mono);color:var(--text3)">${r.dte === 0 ? '0DTE' : r.dte + 'd'}</td>
        <td style="font-family:var(--mono);font-weight:500">$${r.strike}</td>
        <td style="font-family:var(--mono);color:${r.dex >= 0 ? 'var(--green)' : 'var(--red)'}">
          ${r.dex >= 0 ? '+' : ''}${_fmtM(r.dex)}</td>
        <td style="font-family:var(--mono)">${_fmtM(r.gex)}</td>
        <td style="font-family:var(--mono);color:var(--purple)">${_fmtM(r.vanna)}</td>
        <td style="font-family:var(--mono);color:var(--teal)">${_fmtM(r.charm)}</td>
      </tr>`;
    }).join('');
  }

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // [NEW] 만기별 Strike 히트맵 패널
  // heatmap.js의 renderHeatmap()을 재사용 (containerId: mk-expiry-heatmap)
  // live.js의 heatmap-canvas와 완전 분리
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  function _renderExpiryHeatmapPanel(expirations) {
    const btnGroup = _el('mk-ehm-btn-group');
    const container = _el('mk-expiry-heatmap');
    if (!btnGroup || !container) return;

    // 만기 선택에서 반영된 만기만 버튼으로 표시 (Apply를 따라간다)
    const sorted = enabledExpiries(_expiryConfig).filter(exp => expirations[exp]);

    if (!sorted.length) {
      const msg = Object.keys(expirations).length ? '선택된 만기가 없어요' : '만기 데이터 없음';
      btnGroup.innerHTML = `<span style="font-size:12px;color:var(--text3)">${msg}</span>`;
      container.innerHTML = '';
      const flipInfo = _el('mk-ehm-flip');
      if (flipInfo) flipInfo.textContent = '';
      return;
    }

    // 선택된 만기가 없거나 목록에 없으면 첫 번째로 초기화
    if (!_selectedExpiry || !sorted.includes(_selectedExpiry)) {
      _selectedExpiry = sorted[0];
    }

    // 버튼 렌더링
    btnGroup.innerHTML = sorted.map(exp => {
      const dte = _calcDTE(exp, new Date());
      const dteStr = dte === 0 ? '0DTE' : `${dte}d`;
      const cfg = _expiryConfig[exp];
      const isActive = exp === _selectedExpiry;
      return `
        <button class="toggle-btn mk-ehm-btn ${isActive ? 'active' : ''}"
          data-expiry="${exp}"
          style="font-family:var(--mono);font-size:11px;padding:3px 8px;
                 border-left:2px solid ${cfg?.color ?? '#666'}">
          ${exp.slice(5)}<span style="color:var(--text3);font-size:10px;margin-left:3px">(${dteStr})</span>
        </button>`;
    }).join('');

    // 버튼 이벤트
    btnGroup.querySelectorAll('.mk-ehm-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        _selectedExpiry = e.currentTarget.dataset.expiry;
        // 버튼 active 상태 갱신
        btnGroup.querySelectorAll('.mk-ehm-btn').forEach(b => {
          b.classList.toggle('active', b.dataset.expiry === _selectedExpiry);
        });
        _renderSelectedExpiryHeatmap(expirations);
      });
    });

    // 선택된 만기 히트맵 렌더링
    _renderSelectedExpiryHeatmap(expirations);
  }

  function _renderSelectedExpiryHeatmap(expirations) {
    const container = _el('mk-expiry-heatmap');
    if (!container || !_selectedExpiry) return;

    const expiryData = expirations[_selectedExpiry];
    if (!expiryData) {
      container.innerHTML = '<div style="color:var(--text3);font-size:12px;padding:8px">데이터 없음</div>';
      return;
    }

    // .strikes 추출
    const strikes = Array.isArray(expiryData) ? expiryData : (expiryData.strikes ?? []);
    const flipStrike = Array.isArray(expiryData) ? null : (expiryData.flip_strike ?? null);

    if (!strikes.length) {
      container.innerHTML = '<div style="color:var(--text3);font-size:12px;padding:8px">Strike 데이터 없음</div>';
      return;
    }

    // flip_strike 정보 표시
    const flipInfo = _el('mk-ehm-flip');
    if (flipInfo) {
      flipInfo.textContent = flipStrike ? `Flip Zone: $${flipStrike}` : '';
    }

    // heatmap.js renderHeatmap 호출
    // containerId: 'mk-expiry-heatmap' — live.js의 'heatmap-canvas'와 분리
    const spot = _spot;
    renderHeatmap(_id('mk-expiry-heatmap'), strikes, spot || 0);
  }

  // ── 드래그 스크롤 헬퍼 ───────────────────────────────────
  // 마우스/터치 드래그로 좌우 스크롤 (overflow-x:auto 컨테이너에 부착)
  function _attachDragScroll(el) {
    let isDown = false, startX = 0, scrollLeft = 0;

    el.addEventListener('mousedown', (e) => {
      isDown = true;
      el.style.cursor = 'grabbing';
      startX = e.pageX - el.offsetLeft;
      scrollLeft = el.scrollLeft;
    });
    el.addEventListener('mouseleave', () => { isDown = false; el.style.cursor = ''; });
    el.addEventListener('mouseup',    () => { isDown = false; el.style.cursor = ''; });
    el.addEventListener('mousemove',  (e) => {
      if (!isDown) return;
      e.preventDefault();
      const x    = e.pageX - el.offsetLeft;
      const walk = (x - startX) * 1.2;
      el.scrollLeft = scrollLeft - walk;
    });

    // 터치
    let touchStartX = 0, touchScrollLeft = 0;
    el.addEventListener('touchstart', (e) => {
      touchStartX    = e.touches[0].pageX;
      touchScrollLeft = el.scrollLeft;
    }, { passive: true });
    el.addEventListener('touchmove', (e) => {
      const dx = touchStartX - e.touches[0].pageX;
      el.scrollLeft = touchScrollLeft + dx;
    }, { passive: true });
  }

  // ── 헬퍼 ──────────────────────────────────────────────────
  function _setAllEnabled(flag) {
    Object.keys(_draft).forEach(e => { _draft[e].enabled = flag; });
    _renderExpiryPanel();
  }

  function _resetWeights() {
    Object.keys(_draft).forEach(e => {
      _draft[e].weight  = 1.0;
      _draft[e].enabled = true;
    });
    _renderExpiryPanel();
  }

  // 'mk-xxx' → '{prefix}-xxx'
  function _id(id) { return id.startsWith('mk-') ? `${P}-${id.slice(3)}` : id; }
  function _el(id) { return document.getElementById(_id(id)); }

  // 행사가 간격에 맞춘 히트맵 머리글 간격 (SPY 1pt 간격 → 5)
  function _labelStep(strikes) {
    const gaps = [];
    for (let i = 1; i < strikes.length; i++) gaps.push(+(strikes[i] - strikes[i - 1]).toFixed(4));
    gaps.sort((a, b) => a - b);
    const g = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 1;
    const nice = [0.5, 1, 2.5, 5, 10, 25, 50, 100, 250, 500, 1000];
    return nice.find(n => n >= g * 4) ?? nice[nice.length - 1];
  }
  function _onStep(v, step) {
    const r = v / step;
    return Math.abs(r - Math.round(r)) < 1e-6;
  }
  // 포인트 차이 표시 (정수면 그대로, 아니면 소수 둘째 자리까지)
  function _pt(v) { return String(Math.round(v * 100) / 100); }

  function _fmtM(v) {
    if (v == null || isNaN(v)) return '--';
    const abs = Math.abs(v), sign = v < 0 ? '-' : '';
    if (abs >= 1000) return `${sign}${(abs/1000).toFixed(1)}B`;
    if (abs >= 1)    return `${sign}${abs.toFixed(1)}M`;
    return `${sign}${(abs*1000).toFixed(0)}K`;
  }

  function _calcDTE(expiry, today) {
    const exp = new Date(`${expiry}T16:00:00-05:00`);
    return Math.max(0, Math.round((exp - today) / 86_400_000));
  }

  function _fmtDate(date) {
    return `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`;
  }

  function _showError(msg) {
    ['mk-dex','mk-call-wall','mk-put-wall','mk-flip'].forEach(id => {
      const el = _el(id); if (el) el.textContent = '--';
    });
    cfg.onError?.(msg);
  }

  return { init, refresh, load, setSpot, getSymbol: () => _symbol, getSpot: () => _spot };
}

// ── Market 탭 (SPY · QQQ · IWM) ──────────────────────────
const _marketView = createMarketView({
  prefix:         'mk',
  tsId:           'market-ts',
  symbolToggleId: 'market-symbol-toggle',
  defaultSymbol:  'SPY',
  pollMs:         5 * 60_000,
  termMode:       'index',
  gamma:          true,
  nearWindow:     () => 20,
  levelTol:       () => ({ wall: 2, flip: 1 }),
  shortLabel:     '0DTE',
  async fetchData(symbol) {
    const sym = symbol.toLowerCase();
    const [dexRes, snapRes] = await Promise.all([
      fetch(`${WORKER_URL}/api/dex/${sym}`),
      fetch(`${WORKER_URL}/api/snapshot`),
    ]);
    const dexData  = dexRes.ok  ? await dexRes.json() : null;
    const snapData = snapRes.ok ? await snapRes.json() : null;
    if (!dexData?.expirations) return { error: '데이터 없음 -- /api/dex/' + sym };
    return {
      data:       dexData,
      spot:       snapData?.spy?.price ?? 0,
      secondText: snapData?.vix?.price ? snapData.vix.price.toFixed(2) : '--',
    };
  },
});

export function initMarket()    { _marketView.init(); }
export function refreshMarket() { _marketView.refresh(); }
