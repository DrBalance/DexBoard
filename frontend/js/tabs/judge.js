// ============================================
// judge.js — 판단 탭
// 판단 틀(국면 → 전략 → 종목) 순서로 한 화면에 보여 준다.
//   1. 국면: 감마 부호·크기, 플립까지 거리, 중립대
//   2. 감마 텀스트럭처: 만기가 하나씩 지날 때 남는 감마와 플립 (오늘 미결제약정 기준)
//   3. DEX·바나·참: 바나 관문 4개, 참 조건
//   4. 추천 전략과 종목 스캔 (지수 국면이 전략을 정하고, 종목은 레벨만)
//   5. 종목을 누르면 같은 화면을 그 종목 기준으로
// 계산은 judge-engine.js. Radar 탭은 그대로 둔다.
// 조회 탭도 이 화면을 쓴다: loadMarketContext()로 시장 기준(SPY IV·지수 국면)을 받고
// renderStockJudge()로 아무 종목의 판단 화면을 그린다.
// SPX+SPY 지수의 감마 텀스트럭처·가격별 GEX·IV/실현변동성/감마 부호 카드는 마켓 탭 '감마 분석 (SPX)'
// 섹션(gamma-section.js)으로 옮겼다. 그 섹션도 renderTermBlock·renderProfileBlock을 쓴다.
// ============================================
import { CF_API } from '../config.js';
import {
  analyze, makeContext, scanScore, STRATEGIES, JUDGE_THRESHOLDS,
  constantMaturityIv, marketIvInfo, combineIndexChains, COMBO_SYMBOL,
} from '../judge-engine.js';
import { fillGapSection } from '../gap-section.js';
import { fillRiseSection } from '../rise-section.js';

let _data = null;
let _closes = {};
let _ctxBase = null;
let _metrics = {};       // symbol → 요약 (텀스트럭처 없음)
let _detail = {};        // symbol → 텀스트럭처 포함
let _indexSyms = [];
let _indexSym = null;
let _subject = null;     // null = 지수 화면, 문자열 = 종목 상세
let _loading = false;
let _closesOk = false;
let _combo = null;       // SPX+SPY 합친 지수 정보 { ratio, spxDate, spxSpot, spxOiShare } | null
let _spxNote = null;     // SPX를 못 합친 이유 (표시용)
let _market = null;      // 조회 탭·마켓 탭 감마 분석용 시장 요약 { at, ctxBase, idx, combo, spxNote, closesOk, date, idxTicker, idxCloses, comboNote }
let _marketPromise = null;
const MARKET_TTL_MS = 10 * 60 * 1000;
const SPX_MAX_GAP_DAYS = 3;   // SPY 데이터와 SPX 데이터 날짜 차이 허용 (달력일)

const REGIME_CLASS = { compress: 'jd-compress', release: 'jd-release', expand: 'jd-expand', revert: 'jd-revert' };
const POS_LABEL = { above: '플립 위', band: '중립대 안', below: '플립 아래', unknown: '플립 없음' };

export function initJudge() {
  _panel().innerHTML = `<div class="jd-wrap"><div class="jd-status">데이터 불러오는 중…</div></div>`;
  _load();
}

export function refreshJudge() {
  if (!_loading && !_data) _load();
}

function _panel() { return document.getElementById('tab-judge'); }

async function _load() {
  _loading = true;
  try {
    const [chainsRes, closesRes, ivRes, spxRes] = await Promise.all([
      fetch(`${CF_API}/api/v2/chains?near=1`),   // 0~2DTE 근월물 포함
      fetch(`${CF_API}/api/v2/closes?days=45`).catch(() => null),
      fetch(`${CF_API}/api/v2/iv-term?symbol=SPY&days=60`).catch(() => null),   // SPY 30·90일 IV
      fetch(`${CF_API}/api/v2/spx-chain`).catch(() => null),                    // SPX 체인 (SPY와 합쳐 지수 GEX)
    ]);
    if (!chainsRes.ok) throw new Error(`HTTP ${chainsRes.status}`);
    _data = await chainsRes.json();
    _closesOk = !!closesRes?.ok;
    _closes = _closesOk ? ((await closesRes.json())?.closes ?? {}) : {};

    const ivData  = ivRes?.ok  ? await ivRes.json().catch(() => null)  : null;
    const spxData = spxRes?.ok ? await spxRes.json().catch(() => null) : null;
    const mk = _buildMarket(_data, ivData, spxData);
    _ctxBase = mk.ctxBase; _combo = mk.combo; _spxNote = mk.spxNote;
    _data.tickers = mk.tickers;
    _market = null;   // 조회 탭이 쓰는 요약도 새 데이터로

    _metrics = {};
    _detail = {};
    for (const t of (_data.tickers ?? [])) {
      try {
        const m = analyze(t, _ctx(t.symbol));
        if (m) _metrics[t.symbol] = m;
      } catch (e) { console.warn('[judge] analyze 실패', t.symbol, e); }
    }
    // 지수: INDEX 그룹이 없어도 SPY·QQQ·IWM·DIA는 지수로 본다 (없으면 첫 종목이 지수 자리에 올라감)
    _indexSyms = Object.values(_metrics).filter(m => _isIndex(m)).map(m => m.symbol)
      .sort((a, b) => _indexRank(a) - _indexRank(b));
    if (!_indexSym || !_metrics[_indexSym]) {
      _indexSym = _indexSyms[0] ?? Object.keys(_metrics)[0] ?? null;   // SPX+SPY → SPY → QQQ …
    }
    _render();
  } catch (err) {
    _panel().innerHTML = `<div class="jd-wrap"><div class="jd-status jd-err">불러오기 실패: ${_esc(err.message)}</div>
      <button class="jd-btn" id="jd-retry">다시 시도</button></div>`;
    document.getElementById('jd-retry')?.addEventListener('click', _load);
  } finally {
    _loading = false;
  }
}

// 시장 기준 (IV 방향·VIX·만기 달력)과 SPX+SPY 합친 지수를 만든다. 판단 탭과 조회 탭이 같이 쓴다.
//   data: /api/v2/chains 응답, ivData: /api/v2/iv-term, spxData: /api/v2/spx-chain
function _buildMarket(data, ivData, spxData) {
  const vixRaw = data?.vix;
  const vixNow = (vixRaw != null && typeof vixRaw === 'object') ? vixRaw.price : vixRaw;
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });

  // IV 방향 기준: SPY 30일·90일 IV (두 만기 사이 총분산 보간). VIX는 참고로만 표시
  let tickers = data?.tickers ?? [];
  const spy = tickers.find(t => t.symbol === 'SPY');
  const ivTerm = marketIvInfo({
    termNow:  ivData?.term_now ?? null,
    termHist: ivData?.term_hist ?? [],
    scrNow30: spy ? constantMaturityIv(spy.expiries, 30) : null,
    scrHist:  (ivData?.screener ?? []).map(d => ({ date: d.date, iv30: constantMaturityIv(d.expiries, 30) })),
    today,
  });
  const ctxBase = makeContext({ nowMs: Date.now(), today, vixNow: +vixNow || null, vixHist: data?.vix_hist ?? [], ivTerm });

  // 지수: SPX 옵션을 SPY 단위로 바꿔 SPY 체인과 합친 종목(SPX+SPY)을 만든다
  let combo = null, spxNote = null;
  if (spy && spxData?.available) {
    const gap = _dayGap(spxData.date, data?.date);
    if (gap != null && gap > SPX_MAX_GAP_DAYS) {
      spxNote = `SPX 데이터가 ${spxData.date} 것으로 오래돼 SPY만으로 지수를 봤습니다.`;
    } else {
      const c = combineIndexChains(spy, spxData);
      if (c) {
        tickers = [...tickers.filter(t => t.symbol !== COMBO_SYMBOL), c];
        combo = c.combo;
      } else {
        spxNote = 'SPX 데이터가 이상해 SPY만으로 지수를 봤습니다.';
      }
    }
  } else if (spy) {
    spxNote = 'SPX 체인이 아직 저장되지 않아 SPY만으로 지수를 봤습니다.';
  }
  return { ctxBase, combo, spxNote, tickers };
}

const INDEX_SYMS = [COMBO_SYMBOL, 'SPY', 'QQQ', 'IWM', 'DIA'];
function _isIndex(m) { return m.groups.includes('INDEX') || INDEX_SYMS.includes(m.symbol); }
function _indexRank(s) { const i = INDEX_SYMS.indexOf(s); return i < 0 ? 99 : i; }

function _ctx(sym) {
  const rows = _closes[sym === COMBO_SYMBOL ? 'SPY' : sym] ?? [];   // 합친 지수의 실현변동성은 SPY 종가로
  return { ..._ctxBase, closes: rows.map(r => r.close) };
}

function _dayGap(a, b) {
  if (!a || !b) return null;
  const d = (Date.parse(a + 'T00:00:00Z') - Date.parse(b + 'T00:00:00Z')) / 86_400_000;
  return Number.isFinite(d) ? Math.abs(d) : null;
}

function _detailOf(sym) {
  if (!_detail[sym]) {
    const t = (_data?.tickers ?? []).find(x => x.symbol === sym);
    _detail[sym] = t ? analyze(t, _ctx(sym), { withTerm: true }) : null;
  }
  return _detail[sym];
}

// ── 렌더 ──────────────────────────────────────────────────────────
function _render() {
  const panel = _panel();
  if (!panel) return;
  const idx = _indexSym ? _detailOf(_indexSym) : null;
  const subj = _subject ? _detailOf(_subject) : idx;
  const ivDir = _ctxBase?.iv ?? null;   // null이면 IV 방향을 VIX로 대신함

  panel.innerHTML = `
  <div class="jd-wrap">
    <div class="jd-header">
      <span class="jd-title">판단</span>
      <span class="jd-meta">
        데이터 ${_esc(_data?.date ?? '—')}${_marketMeta(_ctxBase)}
      </span>
      ${_indexSyms.length > 1 ? `<span class="jd-index-pick">${_indexSyms.map(s =>
        `<button class="jd-chip${s === _indexSym ? ' active' : ''}" data-index="${_esc(s)}">${_esc(s)}</button>`).join('')}</span>` : ''}
      <button class="jd-btn" id="jd-refresh">↻ 새로고침</button>
    </div>
    ${!_closesOk ? `<div class="jd-note">종가 데이터를 못 불러와 실현변동성(IV − 실현) 조건은 빼고 판단했습니다.</div>` : ''}
    ${!ivDir ? `<div class="jd-note">SPY IV 이력이 아직 부족해 IV 방향은 VIX 5일 방향으로 대신 봤습니다. 옵션 데이터 공급자를 ${JUDGE_THRESHOLDS.ivHistSince.slice(5).replace('-', '/')}에 바꿔 그 전 IV와는 비교하지 않습니다.</div>` : ''}

    ${!_subject && _indexSym === COMBO_SYMBOL && _combo ? `<div class="jd-note">지수는 SPX와 SPY 옵션을 합쳐 봅니다. SPX 행사가와 미결제약정을 SPY 단위로 바꿨고(SPX ÷ ${_combo.ratio.toFixed(2)}), 가격은 SPY 기준입니다. 미결제약정의 약 ${Math.round((_combo.spxOiShare ?? 0) * 100)}%가 SPX입니다. SPX 데이터 ${_esc(_combo.spxDate ?? '—')}.</div>` : ''}
    ${!_subject && _spxNote && _indexSym !== COMBO_SYMBOL ? `<div class="jd-note">${_esc(_spxNote)}</div>` : ''}

    ${_subject ? `<button class="jd-back" id="jd-back">← ${_esc(_indexSym ?? '지수')} 화면으로</button>` : ''}

    ${subj ? _renderSubject(subj, idx) : '<div class="jd-status">데이터가 있는 종목이 없습니다.</div>'}

    ${!_subject && idx ? _renderScan(idx) : ''}
    ${!_subject && idx ? '<div id="jd-gap-slot"></div>' : ''}
    ${!_subject && idx ? '<div id="jd-rise-slot"></div>' : ''}

    <div class="jd-foot">
      옵션 데이터는 하루 한 번 수집한 0~60일 만기 체인입니다. 지수(SPX+SPY)는 SPX 체인을 SPY 단위로 바꿔 더한 것입니다. IV 방향과 기간구조는 SPY 30일·90일 IV(앞뒤 두 만기 사이 총분산 보간)로 보고, 90일 IV는 SPY 전체 만기 데이터에서 따로 쌓습니다. VIX는 참고로만 표시합니다. 임계값은 모두 잠정치이고, 판단 틀은 "DexBoard 판단 틀과 예측 채점표" 문서를 따릅니다.
    </div>
  </div>`;

  document.getElementById('jd-refresh')?.addEventListener('click', () => { if (!_loading) _load(); });
  document.getElementById('jd-back')?.addEventListener('click', () => { _subject = null; _render(); });
  panel.querySelectorAll('[data-index]').forEach(b => b.addEventListener('click', () => {
    _indexSym = b.dataset.index; _subject = null; _render();
  }));
  panel.querySelectorAll('[data-sym]').forEach(r => r.addEventListener('click', () => {
    _subject = r.dataset.sym; _render(); panel.scrollTop = 0; window.scrollTo?.(0, 0);
  }));

  // 6. VIX 갭 스캔 (기존 종목 스캔과 나란히, 따로 불러와서 채움)
  const slot = document.getElementById('jd-gap-slot');
  if (slot && idx) {
    const v = _ctxBase?.iv ?? _ctxBase?.vix ?? null;
    const s = STRATEGIES[idx.regime.key];
    fillGapSection(slot, {
      indexGex: idx.gex, ivChg5d: v?.chg5d ?? null, ivLabel: _ctxBase?.iv ? 'SPY 30일 IV' : 'VIX',
      closes: _closes, indexSyms: _indexSyms, strategyKey: s.key, strategyLabel: s.title,
      fitList: _fitList(idx).map(x => x.m),
      onPick: sym => { _subject = sym; _render(); panel.scrollTop = 0; window.scrollTo?.(0, 0); },
    });
  }

  // 7. 이번 주 상승 후보 (매주 토요일 계산되는 주간 신호 기록)
  const rise = document.getElementById('jd-rise-slot');
  if (rise) {
    fillRiseSection(rise, {
      spotOf: sym => _metrics[sym]?.spot ?? null,
      onPick: sym => { if (!_metrics[sym]) return; _subject = sym; _render(); panel.scrollTop = 0; window.scrollTo?.(0, 0); },
    });
  }
}

// 지금 전략에 맞는 종목 (점수 순) — 5번 종목 스캔과 주간 채점이 같이 쓴다
function _fitList(idx) {
  const s = STRATEGIES[idx.regime.key];
  return Object.values(_metrics).filter(m => !_isIndex(m))
    .map(m => ({ m, sc: scanScore(m, s.key, idx.regime.key) }))
    .filter(x => x.sc.fit).sort((a, b) => b.sc.score - a.sc.score);
}

// 시장 기준 한 줄: SPY IV 30·90일, VIX(참고), 월간 만기
function _marketMeta(ctxBase) {
  const v = ctxBase?.vix ?? {};
  const iv = ctxBase?.ivTerm ?? null;
  const cal = ctxBase?.calendar;
  return `${iv ? ` · SPY IV 30일 <b>${(iv.iv30 * 100).toFixed(1)}%</b>${iv.chg5d != null ? ` <span class="${iv.chg5d > 0 ? 'jd-neg' : 'jd-pos'}">${iv.chg5d > 0 ? '▲' : '▼'}${Math.abs(iv.chg5d * 100).toFixed(1)}% (5일)</span>` : ''}` : ''}
        ${iv?.iv90 != null ? ` · 90일 <b>${(iv.iv90 * 100).toFixed(1)}%</b>` : ''}
        ${iv?.ratio != null ? ` · 30/90 <b class="${iv.inverted ? 'jd-neg' : ''}">${iv.ratio.toFixed(2)}</b>${iv.inverted ? ' 역전' : ''}` : ''}
        ${v.now != null ? ` · <span class="jd-muted">VIX ${v.now.toFixed(2)}${v.chg5d != null ? ` ${v.chg5d > 0 ? '▲' : '▼'}${Math.abs(v.chg5d * 100).toFixed(1)}%` : ''} (참고)</span>` : ''}
        ${cal ? ` · 월간 만기 <b>${cal.opex}</b> · ${cal.window === 'B' ? '지지창' : '약세창'}` : ''}`;
}

function _renderSubject(m, idx, isIndex = !_subject) {
  // SPX+SPY 지수 화면: 감마 텀스트럭처·가격별 GEX·감마 부호/IV/실현변동성은 마켓 탭 감마 분석으로 옮김
  const moved = isIndex && m.symbol === COMBO_SYMBOL;
  let n = 0;
  return `
  <section class="jd-card">
    <div class="jd-card-title">${++n}. 국면 — ${_esc(m.symbol)}${isIndex ? ' (지수)' : ''}</div>
    ${_renderRegime(m, moved)}
  </section>
  ${!isIndex && idx ? _renderVsIndex(m, idx) : ''}
  ${moved ? '' : `<section class="jd-card">
    <div class="jd-card-title">${++n}. 감마 텀스트럭처 (앞으로)</div>
    ${_renderTerm(m)}
  </section>
  <section class="jd-card">
    <div class="jd-card-title">가격별 GEX와 플립</div>
    ${_renderProfile(m)}
  </section>`}
  <section class="jd-card">
    <div class="jd-card-title">${++n}. DEX · 바나 · 참</div>
    ${_renderFlows(m)}
  </section>
  ${isIndex ? `<section class="jd-card">
    <div class="jd-card-title">${++n}. 추천 전략</div>
    ${_renderStrategy(m)}
  </section>` : ''}`;
}

function _renderRegime(m, moved = false) {
  const r = m.regime;
  const gexSide = m.gex >= 0 ? '양감마 (움직임을 누름)' : '음감마 (움직임을 키움)';
  return `
  <div class="jd-regime-row">
    <div class="jd-regime ${REGIME_CLASS[r.key]}">${r.label}${r.band ? '<span class="jd-band-tag">중립대</span>' : ''}</div>
    <div class="jd-regime-why">${r.reasons.map(x => `<div>· ${_esc(x)}</div>`).join('')}</div>
  </div>
  <div class="jd-grid">
    ${_kv('현재가', _px(m.spot) + _spxEq(m, m.spot))}
    ${_kv('플립 (제로감마)', m.flip ? _px(m.flip) + _spxEq(m, m.flip) : (m.flipSide === 'allPositive' ? '±12% 안 전부 양감마' : m.flipSide === 'allNegative' ? '±12% 안 전부 음감마' : '—'))}
    ${_kv('플립까지', m.distPct != null ? `${_pct(m.distPct)} (${m.distBands.toFixed(1)}밴드)` : '—', m.distPct >= 0 ? 'jd-pos' : 'jd-neg')}
    ${_kv('위치', POS_LABEL[m.position] ?? '—')}
    ${_kv('중립대', `플립 ±${(m.bandPct * 100).toFixed(2)}% (하루 1σ)`)}
    ${moved ? '' : _kv('감마', gexSide, m.gex >= 0 ? 'jd-pos' : 'jd-neg')}
    ${_kv('GEX (1% 움직임당)', _m(m.gex), m.gex >= 0 ? 'jd-pos' : 'jd-neg')}
    ${_kv('감마 크기', `${m.gexSize} (순비율 ${(m.gexNorm * 100).toFixed(0)}%)`)}
    ${moved ? '' : _kv('IV 30일 (만기 보간)', m.atmIv != null ? `${(m.atmIv * 100).toFixed(1)}%` : '—')}
    ${m.iv90 != null ? _kv('IV 90일 / 30÷90', `${(m.iv90 * 100).toFixed(1)}% / ${m.ivRatio != null ? m.ivRatio.toFixed(2) : '—'}${m.ivRatio > JUDGE_THRESHOLDS.termInvert ? ' 역전' : ''}`, m.ivRatio > JUDGE_THRESHOLDS.termInvert ? 'jd-neg' : '') : ''}
    ${moved ? '' : _kv('실현변동성 21일', m.rv != null ? `${(m.rv * 100).toFixed(1)}%` : '—')}
    ${moved ? '' : _kv('IV − 실현', m.ivMinusRv != null ? `${m.ivMinusRv >= 0 ? '+' : ''}${(m.ivMinusRv * 100).toFixed(1)}pt` : '—', m.ivMinusRv == null ? '' : m.ivMinusRv >= 0 ? 'jd-pos' : 'jd-neg')}
    ${!moved && m.rv1y != null ? _kv('실현변동성 1년 / IV − 1년', `${(m.rv1y * 100).toFixed(1)}% / ${m.ivMinusRv1y >= 0 ? '+' : ''}${(m.ivMinusRv1y * 100).toFixed(1)}pt`, m.ivMinusRv1y >= 0 ? 'jd-pos' : 'jd-neg') : ''}
    ${_kv('콜월 / 풋 OI 피크', `${m.callWall ? _px(m.callWall) : '—'} / ${m.putPeak ? _px(m.putPeak) : '—'}${m.symbol === COMBO_SYMBOL && _combo && (m.callWall || m.putPeak) ? `<span class="jd-muted"> (SPX ${m.callWall ? _int(m.callWall * _combo.ratio) : '—'} / ${m.putPeak ? _int(m.putPeak * _combo.ratio) : '—'})</span>` : ''}`)}
  </div>
  <div class="jd-hint">중립대 안에서는 크기를 줄이고, 종가가 중립대 밖에서 이틀 버티면 국면을 정합니다.</div>
  ${moved ? `<div class="jd-hint">감마 부호·IV·실현변동성 카드와 감마 텀스트럭처, 가격별 GEX는 마켓 탭 '감마 분석 (SPX)'에서 SPX 가격으로 봅니다. 국면 판정에는 그대로 들어갑니다.</div>` : ''}`;
}

function _renderVsIndex(m, idx) {
  const same = m.regime.key === idx.regime.key;
  const conflict = (idx.gex < 0 && m.gex > 0) || (idx.gex > 0 && m.gex < 0);
  return `<section class="jd-card jd-vs">
    <div class="jd-card-title">지수와 비교</div>
    <div>지수 ${_esc(idx.symbol)}: <b class="${REGIME_CLASS[idx.regime.key]}-t">${idx.regime.label}</b> · 이 종목: <b class="${REGIME_CLASS[m.regime.key]}-t">${m.regime.label}</b>
      ${conflict ? '<span class="jd-badge jd-badge-warn">감마 부호 충돌</span>' : same ? '<span class="jd-badge">같은 국면</span>' : ''}</div>
    <div class="jd-hint">방향과 크기는 지수 국면(${idx.regime.label}: ${_esc(STRATEGIES[idx.regime.key].title)})으로 정하고, 이 종목의 플립 ${m.flip ? _px(m.flip) : '없음(±12% 밖)'} · 콜월 ${m.callWall ? _px(m.callWall) : '—'} · 풋 OI 피크 ${m.putPeak ? _px(m.putPeak) : '—'}는 진입·청산 가격을 고르는 데만 씁니다.
    ${conflict ? (idx.gex < 0 ? ' 지수가 음감마인 급락일에는 종목의 양감마 지지가 쉽게 뚫립니다.' : ' 지수가 조용한 날이나 만기 주에는 종목 레벨이 잘 먹힙니다.') : ''}</div>
  </section>`;
}

// ── 텀스트럭처 ────────────────────────────────────────────────────
// opts.width: 그릴 곳의 실제 픽셀 폭. 주면 SVG 좌표 1 = 화면 1px이라 글씨가 폭에 따라 커지지 않는다
export function renderTermBlock(m, opts = {}) { return _renderTerm(m, opts); }
function _renderTerm(m, opts = {}) {
  const rows = m.term ?? [];
  if (rows.length < 2) return '<div class="jd-status">만기 데이터가 부족합니다.</div>';
  const tr = m.trend;
  const summary = [
    tr?.afterNext ? `다음 만기 ${tr.afterNext.expiry.slice(5)} 뒤: <b>${_esc(tr.afterNext.text)}</b> (${_shareText(tr.afterNext)})` : null,
    tr?.afterMonthly && tr.afterMonthly.expiry !== tr?.afterNext?.expiry ? `월간 만기 ${tr.afterMonthly.expiry.slice(5)} 뒤: <b>${_esc(tr.afterMonthly.text)}</b>` : null,
  ].filter(Boolean);

  return `
  ${summary.length ? `<div class="jd-term-summary">${summary.map(s => `<div>${s}</div>`).join('')}</div>` : ''}
  ${_termSvg(rows, opts.width)}
  <div class="jd-table-wrap"><table class="data-table jd-table">
    <thead><tr><th>시점</th><th>남은 시간</th><th>그 만기의 GEX</th><th>순GEX 비중 (총감마)</th><th>지난 뒤 남는 GEX</th><th>지난 뒤 플립</th><th>지난 뒤 참/일</th></tr></thead>
    <tbody>${rows.map(r => `<tr>
      <td>${r.key === 'now' ? '지금' : _esc(r.expiry) + ' 뒤'}</td>
      <td>${r.key === 'now' ? '—' : r.days < 1 ? `${(r.days * 24).toFixed(1)}시간` : `${r.days.toFixed(1)}일`}</td>
      <td class="${r.gexOwn == null ? '' : r.gexOwn >= 0 ? 'up' : 'down'}">${r.gexOwn == null ? '—' : _m(r.gexOwn)}</td>
      <td>${r.key === 'now' ? '—' : `${_pctOrDash(r.netShare)} <span class="jd-muted">(${_pctOrDash(r.ownShare)})</span>`}</td>
      <td class="${r.gexAfter >= 0 ? 'up' : 'down'}">${_m(r.gexAfter)}</td>
      <td>${r.flipAfter ? _px(r.flipAfter) : r.flipSide === 'allPositive' ? '전부 양' : r.flipSide === 'allNegative' ? '전부 음' : '감마 없음'}</td>
      <td class="${r.charmAfter >= 0 ? 'up' : 'down'}">${_m(r.charmAfter)}</td>
    </tr>`).join('')}</tbody>
  </table></div>
  <div class="jd-hint">오늘 미결제약정이 그대로라는 가정의 그림이라, 새 포지션이 들어오면 매일 다시 그려집니다. "지난 뒤" 값은 남은 만기들을 그 시점까지 시간이 흐른 상태로 다시 계산한 것이라 시간 감쇠(참)가 들어 있습니다. 참/일 양수 = 하루가 지날 때 딜러 매수. 순GEX 비중 = 그 만기의 GEX ÷ 지금 순GEX(위 "축소·확대"와 같은 기준). 괄호 안 총감마 비중은 콜·풋 감마를 절대값으로 더해 비교한 값이라, 콜과 풋이 서로 상쇄되는 만기는 순GEX 비중과 크게 다를 수 있습니다.</div>`;
}

// 다음 만기 요약 괄호: 순GEX 금액과 비중, 총감마 기준 비중
function _shareText(a) {
  const own = a.gexOwn != null ? `그 만기 순GEX ${_m(a.gexOwn)}` : '그 만기';
  const net = a.netShare != null ? ` = 지금 순GEX의 ${Math.round(a.netShare * 100)}%` : '';
  const gross = a.share != null ? ` · 총감마 기준 ${Math.round(a.share * 100)}%` : '';
  return own + net + gross;
}
function _pctOrDash(x) { return x == null || !Number.isFinite(x) ? '—' : `${Math.round(x * 100)}%`; }

function _termSvg(rows, width) {
  const W = width > 0 ? width : 760, H = 220, L = 60, R = 12, Tp = 18, B = 34;
  const n = rows.length;
  const vals = rows.flatMap(r => [r.gexOwn ?? 0, r.gexAfter ?? 0]);
  const maxAbs = Math.max(1e-9, ...vals.map(Math.abs));
  const y = v => Tp + (H - Tp - B) * (1 - (v + maxAbs) / (2 * maxAbs));
  const step = (W - L - R) / n;
  const cx = i => L + step * (i + 0.5);
  const bw = Math.min(28, step * 0.55);
  const bars = rows.map((r, i) => {
    if (r.gexOwn == null) return '';
    const y0 = y(0), y1 = y(r.gexOwn);
    return `<rect x="${(cx(i) - bw / 2).toFixed(1)}" y="${Math.min(y0, y1).toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(1, Math.abs(y1 - y0)).toFixed(1)}" fill="${r.gexOwn >= 0 ? 'var(--green)' : 'var(--red)'}" opacity="0.45"/>`;
  }).join('');
  const line = rows.map((r, i) => `${i ? 'L' : 'M'}${cx(i).toFixed(1)},${y(r.gexAfter).toFixed(1)}`).join(' ');
  const dots = rows.map((r, i) => `<circle cx="${cx(i).toFixed(1)}" cy="${y(r.gexAfter).toFixed(1)}" r="3" fill="${r.gexAfter >= 0 ? 'var(--green)' : 'var(--red)'}"/>`).join('');
  const every = Math.max(1, Math.ceil(36 / step));   // 좁은 화면에서는 날짜를 건너뛰어 겹치지 않게
  const labels = rows.map((r, i) => i % every ? '' : `<text x="${cx(i).toFixed(1)}" y="${H - B + 14}" text-anchor="middle" class="jd-ax">${r.key === 'now' ? '지금' : r.expiry.slice(5)}</text>`).join('');
  return `<svg class="jd-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="만기별 감마 텀스트럭처">
    <line x1="${L}" x2="${W - R}" y1="${y(0)}" y2="${y(0)}" stroke="var(--border2)"/>
    <text x="${L - 6}" y="${y(maxAbs) + 4}" text-anchor="end" class="jd-ax">${_m(maxAbs)}</text>
    <text x="${L - 6}" y="${y(0) + 4}" text-anchor="end" class="jd-ax">0</text>
    <text x="${L - 6}" y="${y(-maxAbs) + 4}" text-anchor="end" class="jd-ax">${_m(-maxAbs)}</text>
    ${bars}
    <path d="${line}" fill="none" stroke="var(--blue)" stroke-width="2"/>
    ${dots}
    ${labels}
    <text x="${W - R}" y="${Tp - 2}" text-anchor="end" class="jd-ax">막대: 그 만기에 걸린 GEX · 선: 그 만기가 지난 뒤 남는 GEX</text>
  </svg>`;
}

// ── 가격별 GEX 프로필 ────────────────────────────────────────────
export function renderProfileBlock(m, opts = {}) { return _renderProfile(m, opts); }
function _renderProfile(m, opts = {}) {
  const p = m.profile ?? [];
  if (!p.length) return '';
  const W = opts.width > 0 ? opts.width : 760, H = 210, L = 60, R = 12, Tp = 12, B = 40;
  const xs = p.map(x => x.price), gs = p.map(x => x.gex);
  const xmin = Math.min(...xs), xmax = Math.max(...xs);
  const maxAbs = Math.max(1e-9, ...gs.map(Math.abs));
  const x = v => L + (W - L - R) * (v - xmin) / (xmax - xmin);
  const y = v => Tp + (H - Tp - B) * (1 - (v + maxAbs) / (2 * maxAbs));
  const path = p.map((pt, i) => `${i ? 'L' : 'M'}${x(pt.price).toFixed(1)},${y(pt.gex).toFixed(1)}`).join(' ');
  // 세로선 라벨은 겹치면 아래 줄로 내린다 (플립과 현재가가 가까울 때)
  const marks = [
    { v: m.putPeak, color: 'var(--red)', dash: true, text: `풋 ${_num(m.putPeak)}` },
    { v: m.callWall, color: 'var(--green)', dash: true, text: `콜월 ${_num(m.callWall)}` },
    { v: m.flip, color: 'var(--amber)', dash: true, text: `G ${_num(m.flip)}` },
    { v: m.spot, color: 'var(--text1)', dash: false, text: `현재 ${_num(m.spot)}` },
  ].filter(k => k.v != null && k.v >= xmin && k.v <= xmax).map(k => ({ ...k, x: x(k.v) }));
  const rowsOf = stackLabels(marks);
  const vlines = marks.map((k, i) =>
    `<line x1="${k.x.toFixed(1)}" x2="${k.x.toFixed(1)}" y1="${Tp}" y2="${H - B}" stroke="${k.color}" ${k.dash ? 'stroke-dasharray="4 3"' : ''}/>
     <text x="${k.x.toFixed(1)}" y="${H - B + 13 + rowsOf[i] * 12}" text-anchor="middle" class="jd-ax" fill="${k.color}">${k.text}</text>`).join('');
  const band = m.flip ? `<rect x="${x(Math.max(xmin, m.flip * (1 - m.bandPct)))}" y="${Tp}" width="${Math.max(0, x(Math.min(xmax, m.flip * (1 + m.bandPct))) - x(Math.max(xmin, m.flip * (1 - m.bandPct))))}" height="${H - Tp - B}" fill="var(--amber)" opacity="0.10"/>` : '';
  return `<svg class="jd-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="가격별 GEX">
    ${band}
    <line x1="${L}" x2="${W - R}" y1="${y(0)}" y2="${y(0)}" stroke="var(--border2)"/>
    <text x="${L - 6}" y="${y(maxAbs) + 4}" text-anchor="end" class="jd-ax">${_m(maxAbs)}</text>
    <text x="${L - 6}" y="${y(-maxAbs) + 4}" text-anchor="end" class="jd-ax">${_m(-maxAbs)}</text>
    <path d="${path}" fill="none" stroke="var(--purple)" stroke-width="2"/>
    ${vlines}
  </svg>
  <div class="jd-hint">현재가를 ±8% 옮겨 가며 GEX를 다시 계산한 곡선입니다(IV는 행사가별로 고정). 0을 지나는 곳이 플립이고, 노란 띠가 중립대입니다.</div>`;
}

// ── DEX·바나·참 ──────────────────────────────────────────────────
function _renderFlows(m) {
  const g = m.vannaGates, c = m.charmGate;
  const mark = p => p === true ? '<span class="jd-ok">통과</span>' : p === false ? '<span class="jd-no">미통과</span>' : '<span class="jd-na">판단 불가</span>';
  const ivDirText = g.ivDir < 0 ? 'IV 하락 중' : g.ivDir > 0 ? 'IV 상승 중' : 'IV 방향 뚜렷하지 않음';
  const vannaDirText = g.flowDir > 0 ? '딜러 매수 쪽' : g.flowDir < 0 ? '딜러 매도 쪽' : '방향 없음';
  return `
  <div class="jd-grid">
    ${_kv('DEX (미결제약정 델타)', _m(m.dex), m.dex >= 0 ? 'jd-pos' : 'jd-neg')}
    ${_kv('바나: IV 1pt 하락 때 딜러', `${m.vanna1 >= 0 ? '매수' : '매도'} ${_m(Math.abs(m.vanna1))}`, m.vanna1 >= 0 ? 'jd-pos' : 'jd-neg')}
    ${_kv('참: 하루 지날 때 딜러', `${m.charm1d >= 0 ? '매수' : '매도'} ${_m(Math.abs(m.charm1d))}`, m.charm1d >= 0 ? 'jd-pos' : 'jd-neg')}
    ${_kv('감마 흐름 (하루 1σ 움직임)', m.gammaFlow != null ? _m(m.gammaFlow) : '—')}
    ${_kv(`바나 흐름 (IV ${m.ivShockPts != null ? m.ivShockPts.toFixed(1) : '?'}pt 하락)`, m.vannaFlow != null ? _m(m.vannaFlow) : '—', (m.vannaFlow ?? 0) >= 0 ? 'jd-pos' : 'jd-neg')}
    ${_kv('지금 IV 방향', `${ivDirText} → 바나 ${vannaDirText}`)}
  </div>
  <div class="jd-sub-title">바나가 중요한 때 (관문 ${JUDGE_THRESHOLDS.vannaGatesMin}개 이상 통과) — <b class="${g.matters ? 'jd-pos' : 'jd-muted'}">${g.matters ? `바나가 중요한 주 (${g.passed}/4)` : `바나는 판단에서 뺌 (${g.passed}/4)`}</b></div>
  <table class="data-table jd-table jd-gates"><tbody>
    ${g.list.map(x => `<tr><td>${_esc(x.label)}</td><td>${mark(x.pass)}</td><td class="jd-why">${_esc(x.why ?? '')}</td></tr>`).join('')}
  </tbody></table>
  <div class="jd-sub-title">참이 작용하기 쉬운 조건 — <b class="${c.matters ? 'jd-pos' : 'jd-muted'}">${c.matters ? `작용하기 쉬움 (하루 ${c.dir >= 0 ? '딜러 매수' : '딜러 매도'}, 오후에 커짐)` : '조건 미충족'}</b></div>
  <table class="data-table jd-table jd-gates"><tbody>
    ${c.checks.map(x => `<tr><td>${_esc(x.label)}</td><td>${mark(x.pass)}</td><td class="jd-why">${_esc(x.why ?? '')}</td></tr>`).join('')}
  </tbody></table>
  <div class="jd-hint">바나 흐름 = 딜러의 바나 노출 × IV 변화. 같은 노출도 IV가 빠지면 되사기(매수), IV가 오르면 매도가 됩니다. 종목도 IV 방향은 SPY 30일 IV의 5일 방향으로 대신 봅니다(이력이 부족하면 VIX).</div>`;
}

function _renderStrategy(m) {
  const s = STRATEGIES[m.regime.key];
  return `
  <div class="jd-strategy">
    <div class="jd-strategy-title ${REGIME_CLASS[m.regime.key]}-t">${m.regime.label} → ${_esc(s.title)}${m.regime.band ? ' (중립대: 크기 축소)' : ''}</div>
    <div>${_esc(s.action)}</div>
    <div class="jd-hint">하지 말 것: ${_esc(s.avoid)}</div>
    <div class="jd-hint">방향과 크기는 이 지수 국면으로 정하고, 종목 GEX는 진입·청산 가격을 고르는 데만 씁니다.</div>
  </div>`;
}

// ── 종목 스캔 ────────────────────────────────────────────────────
function _renderScan(idx) {
  const s = STRATEGIES[idx.regime.key];
  const list = Object.values(_metrics).filter(m => !_isIndex(m));
  const scored = list.map(m => ({ m, sc: scanScore(m, s.key, idx.regime.key) }));
  const fit = scored.filter(x => x.sc.fit).sort((a, b) => b.sc.score - a.sc.score);
  const rest = scored.filter(x => !x.sc.fit).sort((a, b) => a.m.symbol.localeCompare(b.m.symbol));
  const top = fit.slice(0, 30);
  const maxScore = Math.max(1, ...top.map(x => x.sc.score));

  return `
  <section class="jd-card">
    <div class="jd-card-title">5. 종목 스캔 — ${_esc(s.scan)} <span class="jd-muted">(${fit.length}개 중 상위 ${top.length})</span></div>
    ${top.length ? `<div class="jd-table-wrap"><table class="data-table jd-table jd-scan">
      <thead><tr><th>#</th><th>종목</th><th>자기 국면</th><th>위치</th><th>플립 거리</th><th>GEX 순비율</th><th>다음 만기 감마</th><th>바나÷감마</th><th>IV−실현</th><th>콜월 / 풋 피크</th><th>점수</th><th>근거</th></tr></thead>
      <tbody>${top.map((x, i) => _scanRow(x, i, maxScore)).join('')}</tbody>
    </table></div>` : '<div class="jd-status">이 전략에 맞는 종목이 없습니다.</div>'}
    <details class="jd-rest"><summary>전략과 안 맞는 종목 ${rest.length}개</summary>
      <div class="jd-rest-list">${rest.map(x => `<span class="jd-chip jd-chip-sm" data-sym="${_esc(x.m.symbol)}">${_esc(x.m.symbol)} <i class="${REGIME_CLASS[x.m.regime.key]}-t">${x.m.regime.label}</i></span>`).join('')}</div>
    </details>
    <div class="jd-hint">종목을 누르면 같은 화면을 그 종목 기준으로 보여 줍니다. "충돌"은 지수 국면과 종목 감마 성격이 반대인 경우입니다.</div>
  </section>`;
}

function _scanRow({ m, sc }, i, maxScore) {
  const w = Math.max(2, Math.round(60 * sc.score / maxScore));
  const vr = (m.vannaFlow != null && m.gammaFlow) ? m.vannaFlow / m.gammaFlow : null;
  return `<tr class="jd-row" data-sym="${_esc(m.symbol)}">
    <td>${i + 1}</td>
    <td><b>${_esc(m.symbol)}</b>${m.groups.includes('MY') ? ' <span class="jd-badge">MY</span>' : ''}${sc.conflict ? ' <span class="jd-badge jd-badge-warn">충돌</span>' : ''}</td>
    <td class="${REGIME_CLASS[m.regime.key]}-t">${m.regime.label}${m.regime.band ? '·중립' : ''}</td>
    <td>${POS_LABEL[m.position]}</td>
    <td>${m.distPct != null ? `${_pct(m.distPct)} (${m.distBands.toFixed(1)})` : m.flipSide === 'allPositive' || m.flipSide === 'allNegative' ? '±12% 밖' : '—'}</td>
    <td class="${m.gexNorm >= 0 ? 'up' : 'down'}">${(m.gexNorm * 100).toFixed(0)}% ${m.gexSize}</td>
    <td>${m.nextShare != null ? Math.round(m.nextShare * 100) + '%' : '—'}</td>
    <td>${vr != null ? vr.toFixed(2) : '—'}</td>
    <td class="${m.ivMinusRv == null ? '' : m.ivMinusRv >= 0 ? 'up' : 'down'}">${m.ivMinusRv != null ? (m.ivMinusRv * 100).toFixed(1) + 'pt' : '—'}</td>
    <td>${m.callWall ? _num(m.callWall) : '—'} / ${m.putPeak ? _num(m.putPeak) : '—'}</td>
    <td><span class="jd-scorebar" style="width:${w}px"></span> ${sc.score.toFixed(0)}</td>
    <td class="jd-why">${_esc(sc.why.join(' · '))}</td>
  </tr>`;
}

// ── 조회 탭용 ────────────────────────────────────────────────────
// 시장 기준(IV 방향·VIX·만기 달력)과 지수 국면. 판단 탭이 이미 불러왔으면 그것을 쓰고,
// 아니면 SPY·SPX만 가볍게 불러온다. 10분 동안 재사용.
export async function loadMarketContext({ force = false } = {}) {
  if (!force && _market && Date.now() - _market.at < MARKET_TTL_MS) return _market;
  if (_marketPromise) return _marketPromise;
  _marketPromise = (async () => {
    try {
      if (!force && _ctxBase && _indexSym && _metrics[_indexSym]) {
        const tk = _data.tickers ?? [];
        _market = { at: Date.now(), ctxBase: _ctxBase, idx: _metrics[_indexSym], combo: _combo,
          spxNote: _indexSym === COMBO_SYMBOL ? null : _spxNote, closesOk: _closesOk, date: _data?.date ?? null,
          idxTicker: tk.find(t => t.symbol === COMBO_SYMBOL) ?? tk.find(t => t.symbol === 'SPY') ?? null,
          idxCloses: (_closes.SPY ?? []).map(r => r.close), comboNote: _spxNote };
        return _market;
      }
      const [chainsRes, closesRes, ivRes, spxRes] = await Promise.all([
        fetch(`${CF_API}/api/v2/chains?near=1&symbol=SPY`),
        fetch(`${CF_API}/api/v2/closes?days=45&symbol=SPY`).catch(() => null),
        fetch(`${CF_API}/api/v2/iv-term?symbol=SPY&days=60`).catch(() => null),
        fetch(`${CF_API}/api/v2/spx-chain`).catch(() => null),
      ]);
      if (!chainsRes.ok) throw new Error(`HTTP ${chainsRes.status}`);
      const data = await chainsRes.json();
      const closesOk = !!closesRes?.ok;
      const spyCloses = closesOk ? ((await closesRes.json().catch(() => null))?.closes?.SPY ?? []) : [];
      const ivData  = ivRes?.ok  ? await ivRes.json().catch(() => null)  : null;
      const spxData = spxRes?.ok ? await spxRes.json().catch(() => null) : null;
      const mk = _buildMarket(data, ivData, spxData);
      const it = mk.tickers.find(t => t.symbol === COMBO_SYMBOL) ?? mk.tickers.find(t => t.symbol === 'SPY');
      let idx = null;
      try { idx = it ? analyze(it, { ...mk.ctxBase, closes: spyCloses.map(r => r.close) }) : null; }
      catch (e) { console.warn('[judge] 지수 분석 실패', e); }
      _market = { at: Date.now(), ctxBase: mk.ctxBase, idx, combo: mk.combo,
        spxNote: idx?.symbol === COMBO_SYMBOL ? null : mk.spxNote, closesOk, date: data?.date ?? null,
        idxTicker: it ?? null, idxCloses: spyCloses.map(r => r.close), comboNote: mk.spxNote };
      return _market;
    } finally {
      _marketPromise = null;
    }
  })();
  return _marketPromise;
}

// 조회한 종목 하나의 판단 화면을 container에 그린다.
//   t: { symbol, spot_price, expiries:[{expiry_date, dte, atm_iv, strikes:[{strike, call_oi, put_oi, call_iv, put_iv, avg_iv}]}] }
//   closes: [{date, close}] | null (21일 실현변동성용), market: loadMarketContext() 결과 | null
//   opts.marketError: 시장 기준을 못 불러온 이유 (표시용)
// 반환: analyze 결과 (없으면 null)
export function renderStockJudge(container, t, closes, market, { marketError = null, sourceNote = '' } = {}) {
  if (!container) return null;
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const base = market?.ctxBase ?? makeContext({ nowMs: Date.now(), today, vixNow: null, vixHist: [] });
  const closeVals = (closes ?? []).map(r => r.close).filter(v => v > 0);
  let m = null;
  try {
    m = analyze(t, { ...base, nowMs: Date.now(), closes: closeVals.length ? closeVals : null }, { withTerm: true });
  } catch (e) { console.warn('[judge] 종목 분석 실패', t?.symbol, e); }
  if (!m) {
    container.innerHTML = `<div class="jd-wrap"><div class="jd-status">${_esc(t?.symbol ?? '')} 판단에 쓸 미결제약정이 부족합니다.</div></div>`;
    return null;
  }
  // 이 종목 자체의 IV 기간구조 (조회 체인은 120일까지 있어서 90일 IV를 만들 수 있다)
  m.iv90 = constantMaturityIv(t.expiries, 90);
  m.ivRatio = (m.atmIv && m.iv90) ? m.atmIv / m.iv90 : null;
  const idx = market?.idx ?? null;

  const notes = [
    !market ? `시장 기준을 불러오지 못해${marketError ? `(${_esc(marketError)})` : ''} IV 방향·지수 비교 없이 판단했습니다.` : null,
    market && !market.ctxBase?.iv ? 'SPY IV 이력이 아직 부족해 IV 방향은 VIX 5일 방향으로 대신 봤습니다.' : null,
    !closeVals.length ? '이 종목의 일별 종가를 못 받아 실현변동성(IV − 실현) 조건은 빼고 판단했습니다.'
      : closeVals.length < JUDGE_THRESHOLDS.rvDays + 1 ? `종가가 ${closeVals.length}일치뿐이라 21일 실현변동성은 빼고 판단했습니다.` : null,
    market?.spxNote ? _esc(market.spxNote) : null,
  ].filter(Boolean);

  container.innerHTML = `
  <div class="jd-wrap jd-embed">
    <div class="jd-header">
      <span class="jd-title">판단 · ${_esc(m.symbol)}</span>
      <span class="jd-meta">시장 기준${_marketMeta(market?.ctxBase)}</span>
    </div>
    ${notes.map(n => `<div class="jd-note">${n}</div>`).join('')}
    ${_renderSubject(m, idx, false)}
    <div class="jd-foot">
      조회한 종목 체인(120일 이내 만기, 현재가 ±30% 행사가)으로 판단 탭과 같은 엔진을 돌린 결과입니다${sourceNote ? ` (${_esc(sourceNote)})` : ''}.
      IV 방향은 판단 탭처럼 SPY 30일 IV의 5일 방향을 따르고, 이 종목의 IV 이력은 아직 쌓지 않아 종목 자체 IV의 5일 변화와 90일 IV 고점 꺾임은 보지 않습니다.
      30÷90은 지금 체인 하나로 만든 값입니다. 추천 전략과 종목 스캔은 지수 화면에만 있습니다.
    </div>
  </div>`;
  return m;
}

// 차트 세로선 라벨(풋·콜월·플립·현재가)이 겹치면 아래 줄로 내린다. 반환: 같은 순서의 줄 번호 (마켓 탭 감마 분석도 씀)
export function stackLabels(items, { pad = 4 } = {}) {
  const ends = [];   // 줄마다 마지막 라벨 오른쪽 끝
  const rows = new Array(items.length);
  items.map((it, i) => ({ ...it, i })).sort((a, b) => a.x - b.x).forEach(it => {
    const half = textWidth(it.text) / 2;
    let r = ends.findIndex(e => e + pad <= it.x - half);
    if (r < 0) { r = ends.length; ends.push(-Infinity); }
    ends[r] = it.x + half;
    rows[it.i] = r;
  });
  return rows;
}

// 10px 차트 글씨의 대략 폭: 한글 10px, 그 밖 6px
export function textWidth(text) {
  let w = 0;
  for (const ch of String(text ?? '')) w += /[\u3131-\uD79D]/.test(ch) ? 10 : 6;
  return w;
}

// ── 포맷 ─────────────────────────────────────────────────────────
function _kv(k, v, cls = '') {
  return `<div class="jd-kv"><div class="jd-k">${_esc(k)}</div><div class="jd-v ${cls}">${v}</div></div>`;
}
function _m(x) {
  if (x == null || !Number.isFinite(x)) return '—';
  const a = Math.abs(x);
  const s = a >= 1000 ? `${(a / 1000).toFixed(2)}B` : a >= 10 ? `${a.toFixed(0)}M` : a >= 1 ? `${a.toFixed(1)}M` : `${a.toFixed(2)}M`;
  return `${x < 0 ? '−' : ''}$${s}`;
}
// 합친 지수일 때 SPX 환산값 (SPY 가격 × 비율)
function _spxEq(m, x) {
  if (m?.symbol !== COMBO_SYMBOL || !_combo || x == null) return '';
  return ` <span class="jd-muted">(SPX ${_int(x * _combo.ratio)})</span>`;
}
function _int(x) { return Math.round(x).toLocaleString('en-US'); }
function _px(x) { return x == null ? '—' : `$${_num(x)}`; }
function _num(x) { return x == null ? '—' : (x >= 1000 ? _int(x) : x >= 100 ? x.toFixed(1) : x.toFixed(2)); }
function _pct(x) { return `${x >= 0 ? '+' : ''}${(x * 100).toFixed(2)}%`; }
function _esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

