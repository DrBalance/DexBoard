// ============================================
// option-check.js — 조회 탭 '옵션 한 개 점검' 카드
//
// 만기·콜/풋·행사가를 고르면 마켓메이커가 옵션 하나를 보는 순서대로 보여 준다.
//   1. 호가와 스프레드: 매수·매도·중간가, (매도−매수) ÷ 중간가
//   2. IV: 이 옵션 IV vs 같은 만기 ATM IV
//   3. 기대 변동폭: 현재가 × ATM IV × √T, 행사가가 그 안인지
//   4. 만기에 내가격으로 끝날 확률 (블랙숄즈 위험중립 확률, 이 옵션 IV로)
//   5. 델타: 지금, 현재가 ±5% 움직였을 때
//   6. IV 민감도: IV 1포인트당 계약 하나 손익(베가 × 100), IV ±10포인트 손익(다시 계산)
//   7. 공정가: 21일·1년 실현변동성으로 다시 계산한 값 vs 시장 중간가
// 조회 응답(body.expirations·closes·closes_1y)만 써서 크레딧이 더 들지 않는다.
// 금리는 서버 그릭스(vanna_analyzer calcGreeks)와 같은 5%, 배당은 뺐다.
// ============================================
import { realizedVol, yearsToExpiry, JUDGE_THRESHOLDS } from './judge-engine.js';

export const OC = {
  r:          0.05,   // 무위험 금리 (서버 그릭스와 같게)
  multiplier: 100,    // 계약 하나 = 100주
  move:       0.05,   // 델타를 다시 볼 현재가 움직임 ±5%
  ivShock:    0.10,   // IV ±10포인트
  wideSpread: 0.10,   // 스프레드가 중간가의 10% 넘으면 '넓음'
  fairBand:   0.05,   // 시장가가 공정가와 5% 안이면 '비슷함'
  minSigma:   0.01,
};

// ─── 블랙숄즈 ─────────────────────────────────────────────────────
// 표준정규 누적분포 (Abramowitz–Stegun 7.1.26, 오차 1.5e-7)
export function normCdf(x) {
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x / 2);
  return x >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}
const normPdf = x => Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);

// type: 'C' | 'P', T: 년, sigma: 연 변동성(0.4 = 40%)
export function bs(type, S, K, T, sigma, r = OC.r) {
  const put = type === 'P';
  if (!(S > 0 && K > 0)) return null;
  if (!(T > 0) || !(sigma > 0)) {
    const intrinsic = put ? Math.max(K - S, 0) : Math.max(S - K, 0);
    return { price: intrinsic, delta: put ? (S < K ? -1 : 0) : (S > K ? 1 : 0), vega: 0, probItm: put ? +(S < K) : +(S > K) };
  }
  const sq = Math.sqrt(T);
  const d1 = (Math.log(S / K) + (r + sigma * sigma / 2) * T) / (sigma * sq);
  const d2 = d1 - sigma * sq;
  const disc = K * Math.exp(-r * T);
  const price = put ? disc * normCdf(-d2) - S * normCdf(-d1) : S * normCdf(d1) - disc * normCdf(d2);
  return {
    price: Math.max(price, 0),
    delta: put ? normCdf(d1) - 1 : normCdf(d1),
    vega:  S * normPdf(d1) * sq * 0.01,          // IV 1포인트(0.01)당 옵션 한 주 가격 변화
    probItm: put ? normCdf(-d2) : normCdf(d2),   // 만기에 내가격일 위험중립 확률
  };
}

// ─── 점검 ─────────────────────────────────────────────────────────
// 입력: spot, strike, type('C'|'P'), T(년), iv(이 옵션), atmIv(같은 만기), bid, ask, quoteOff,
//       rv21, rv1y (연 변동성, 없으면 null)
export function checkOption({ spot, strike, type, T, iv, atmIv = null, bid = null, ask = null, quoteOff = false,
  rv21 = null, rv1y = null } = {}) {
  if (!(spot > 0 && strike > 0) || !(iv > 0) || !(T > 0)) return null;
  const mult = OC.multiplier;
  const now = bs(type, spot, strike, T, iv);

  // 1. 호가
  const hasQuote = bid > 0 && ask > 0 && ask >= bid;
  const mid = hasQuote ? (bid + ask) / 2 : null;
  const spread = hasQuote ? ask - bid : null;
  const spreadPct = hasQuote && mid > 0 ? spread / mid : null;
  const market = mid ?? now.price;            // 호가가 없으면 IV로 계산한 값

  // 2. IV vs ATM
  const ivDiff = atmIv > 0 ? iv - atmIv : null;

  // 3. 기대 변동폭 (ATM IV, 없으면 이 옵션 IV)
  const emIv = atmIv > 0 ? atmIv : iv;
  const emAbs = spot * emIv * Math.sqrt(T);
  const em = { abs: emAbs, pct: emAbs / spot, lo: spot - emAbs, hi: spot + emAbs,
    inside: strike >= spot - emAbs && strike <= spot + emAbs };

  // 5. 델타 ±5%
  const moveAbs = spot * OC.move;
  const up = bs(type, spot + moveAbs, strike, T, iv);
  const down = bs(type, spot - moveAbs, strike, T, iv);

  // 6. IV 민감도 (계약 하나, 산 사람 기준. 판 사람은 부호 반대)
  const ivUp = bs(type, spot, strike, T, iv + OC.ivShock).price;
  const ivDown = bs(type, spot, strike, T, Math.max(OC.minSigma, iv - OC.ivShock)).price;
  const vega = {
    perPoint: now.vega * mult,
    up10: (ivUp - now.price) * mult,
    down10: (ivDown - now.price) * mult,
  };

  // 7. 공정가
  const fair = (sig) => (sig > 0 ? bs(type, spot, strike, T, sig).price : null);
  const fair21 = fair(rv21), fair1y = fair(rv1y);
  const verdict = fairVerdict(market, fair21, fair1y);

  return {
    type, spot, strike, T, days: T * 365, iv, atmIv, ivDiff,
    bid: hasQuote ? bid : null, ask: hasQuote ? ask : null, mid, spread, spreadPct, quoteOff: hasQuote && !!quoteOff,
    wide: spreadPct != null && spreadPct > OC.wideSpread,
    market, marketFromQuote: mid != null, modelPrice: now.price,
    em, probItm: now.probItm,
    delta: now.delta, moveAbs, deltaUp: up.delta, deltaDown: down.delta,
    vega,
    rv21, rv1y, fair21, fair1y, verdict,
  };
}

// 시장가 vs 공정가 판정. diff = 시장가 ÷ 공정가 − 1 (양수 = 시장가가 비쌈)
export function fairVerdict(market, fair21, fair1y, band = OC.fairBand) {
  const cmp = (f) => {
    if (!(f > 0) || !(market > 0)) return null;
    const diff = market / f - 1;
    return { diff, side: diff > band ? 'rich' : diff < -band ? 'cheap' : 'fair' };
  };
  const a = cmp(fair21), b = cmp(fair1y);
  const sides = [a?.side, b?.side].filter(Boolean);
  let key;
  if (!sides.length) key = 'none';
  else if (sides.every(s => s === 'rich')) key = 'rich';
  else if (sides.every(s => s === 'cheap')) key = 'cheap';
  else if (sides.every(s => s === 'fair')) key = 'fair';
  else key = 'mixed';
  return { key, rv21: a, rv1y: b };
}

// 조회 응답의 만기 하나·행사가 하나 → checkOption 입력
//   body: 조회 응답, expiry: 'YYYY-MM-DD', strike: 숫자, type: 'C'|'P'
export function optionInputFromLookup(body, expiry, strike, type, nowMs = Date.now()) {
  const e = body?.expirations?.[expiry];
  const s = (e?.strikes ?? []).find(x => x.strike === strike);
  const spot = Number(body?.spot);
  if (!e || !s || !(spot > 0)) return null;
  const put = type === 'P';
  const iv = (put ? s.put_iv : s.call_iv) || s.avg_iv || null;
  const closes = (body?.closes ?? []).map(r => r.close).filter(v => v > 0);
  const long = (body?.closes_1y ?? []).filter(v => v > 0);
  return {
    spot, strike, type, iv,
    T: yearsToExpiry({ expiry_date: expiry, dte: e.dte }, nowMs),
    atmIv: e.atm_iv ?? null,
    bid: put ? s.put_bid ?? null : s.call_bid ?? null,
    ask: put ? s.put_ask ?? null : s.call_ask ?? null,
    quoteOff: !!s.quote_off,
    rv21: realizedVol(closes),
    rv1y: realizedVol(long.length ? long : closes, JUDGE_THRESHOLDS.rv1yDays),
  };
}

// 기본으로 고를 만기: 30일에 가장 가까운 만기 (7일 이상), 없으면 첫 만기
export function defaultCheckExpiry(expirations) {
  const list = Object.entries(expirations ?? {}).filter(([, e]) => e?.dte != null && e.dte >= 0)
    .sort(([a], [b]) => a.localeCompare(b));
  if (!list.length) return null;
  const pool = list.filter(([, e]) => e.dte >= 7);
  return ([...(pool.length ? pool : list)].sort(([, a], [, b]) => Math.abs(a.dte - 30) - Math.abs(b.dte - 30))[0])[0];
}

// 기본 행사가: 현재가에 가장 가까운 행사가
export function nearestStrike(exp, spot) {
  const ks = (exp?.strikes ?? []).map(s => s.strike);
  if (!ks.length || !(spot > 0)) return null;
  return ks.reduce((b, k) => (Math.abs(k - spot) < Math.abs(b - spot) ? k : b), ks[0]);
}

// ─── 화면 ────────────────────────────────────────────────────────
const _st = { el: null, body: null, sym: null, expiry: null, type: 'C', strike: null };
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const md = d => d ? `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}` : '—';
const pct = (x, d = 1) => x == null ? '—' : `${(x * 100).toFixed(d)}%`;
const pt = x => x == null ? '—' : `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}pt`;
const usd = (x, d = 2) => x == null ? '—' : `${x < 0 ? '−' : ''}$${Math.abs(x).toFixed(d)}`;
const usdS = x => x == null ? '—' : `${x >= 0 ? '+' : '−'}$${Math.abs(x).toFixed(Math.abs(x) < 10 ? 2 : 0)}`;
const kTxt = k => k == null ? '—' : (k >= 100 ? (Number.isInteger(k) ? String(k) : k.toFixed(1)) : k.toFixed(2));
const dl = x => x == null ? '—' : x.toFixed(2);

export function renderOptionCheck(el, body, sym) {
  if (!el) return;
  const symChanged = _st.sym !== sym;
  _st.el = el; _st.body = body; _st.sym = sym;
  const exps = body?.expirations ?? {};
  if (symChanged || !_st.expiry || !exps[_st.expiry]) {
    _st.expiry = defaultCheckExpiry(exps);
    _st.strike = null;
  }
  const e = exps[_st.expiry];
  if (_st.strike == null || !(e?.strikes ?? []).some(s => s.strike === _st.strike)) _st.strike = nearestStrike(e, Number(body?.spot));
  _render();
}

function _render() {
  const el = _st.el, body = _st.body;
  if (!el) return;
  const exps = body?.expirations ?? {};
  const dates = Object.keys(exps).filter(d => exps[d]?.dte != null && exps[d].dte >= 0).sort();
  if (!dates.length || !_st.expiry) { el.innerHTML = `<div class="jd-status" style="padding:12px 16px">점검할 만기가 없습니다.</div>`; return; }
  const e = exps[_st.expiry];
  const spot = Number(body?.spot);
  const strikes = (e?.strikes ?? []).map(s => s.strike).sort((a, b) => a - b);

  const selStyle = 'background:var(--bg3);border:1px solid var(--border);border-radius:6px;color:var(--text1);padding:4px 8px;font-family:var(--mono);font-size:12px';
  const controls = `<div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:10px">
    <label style="font-size:12px;color:var(--text2)">만기
      <select data-oc="expiry" style="${selStyle}">${dates.map(d => `<option value="${esc(d)}"${d === _st.expiry ? ' selected' : ''}>${md(d)} (${exps[d].dte}일)${exps[d].expiry_type === 'monthly' ? ' 월물' : ''}</option>`).join('')}</select>
    </label>
    <span style="display:inline-flex;gap:4px">
      <button class="toggle-btn${_st.type === 'C' ? ' active' : ''}" data-oc-type="C" style="font-size:12px;padding:2px 10px">콜</button>
      <button class="toggle-btn${_st.type === 'P' ? ' active' : ''}" data-oc-type="P" style="font-size:12px;padding:2px 10px">풋</button>
    </span>
    <label style="font-size:12px;color:var(--text2)">행사가
      <select data-oc="strike" style="${selStyle}">${strikes.map(k => `<option value="${k}"${k === _st.strike ? ' selected' : ''}>${kTxt(k)}${spot > 0 ? ` (${k >= spot ? '+' : ''}${((k / spot - 1) * 100).toFixed(1)}%)` : ''}</option>`).join('')}</select>
    </label>
  </div>`;

  const input = optionInputFromLookup(body, _st.expiry, _st.strike, _st.type);
  const c = input ? checkOption(input) : null;
  el.innerHTML = `<div style="padding:12px 16px">${controls}${c ? _body(c) : `<div class="jd-status">이 행사가는 ${_st.type === 'C' ? '콜' : '풋'} IV가 없어 점검할 수 없습니다. 다른 행사가를 골라 주세요.</div>`}</div>`;

  el.querySelector('[data-oc="expiry"]')?.addEventListener('change', (ev) => {
    _st.expiry = ev.target.value;
    _st.strike = nearestStrike(exps[_st.expiry], spot);
    _render();
  });
  el.querySelector('[data-oc="strike"]')?.addEventListener('change', (ev) => { _st.strike = Number(ev.target.value); _render(); });
  el.querySelectorAll('[data-oc-type]').forEach(b => b.addEventListener('click', () => { _st.type = b.dataset.ocType; _render(); }));
}

function _row(n, title, html) {
  return `<div style="display:flex;gap:10px;padding:7px 0;border-bottom:1px solid var(--border)">
    <div style="font-family:var(--mono);font-weight:700;color:var(--amber);min-width:14px">${n}</div>
    <div style="flex:1"><div style="font-size:13px;font-weight:600;color:var(--text1)">${title}</div>
    <div style="font-size:13px;color:var(--text2);margin-top:2px;line-height:1.5">${html}</div></div></div>`;
}

function _body(c) {
  const name = `${esc(_st.sym)} ${kTxt(c.strike)} ${c.type === 'C' ? '콜' : '풋'} · ${md(_st.expiry)} 만기 (${c.days < 1 ? `${(c.days * 24).toFixed(0)}시간` : `${c.days.toFixed(0)}일`})`;
  const itmWord = c.type === 'C' ? `${kTxt(c.strike)} 위에서` : `${kTxt(c.strike)} 아래에서`;
  const rows = [
    _row(1, '호가', c.marketFromQuote
      ? `매수 <b>${usd(c.bid)}</b> · 매도 <b>${usd(c.ask)}</b> · 중간 <b>${usd(c.mid)}</b>${c.quoteOff ? ' <span class="jd-badge jd-badge-warn">정규장 밖 호가</span>' : ''}`
      : `호가가 없어 IV로 계산한 값 <b>${usd(c.modelPrice)}</b>을 시장가로 씁니다.`),
    _row(2, '스프레드', c.spread != null
      ? `${usd(c.spread)}, 중간가의 <b class="${c.wide ? 'down' : ''}">${pct(c.spreadPct)}</b>${c.wide ? ' <span class="jd-badge jd-badge-warn">넓음</span> 지정가로, 중간가 근처부터' : ''}`
      : '—'),
    _row(3, 'IV', `이 옵션 <b>${pct(c.iv)}</b> · 같은 만기 ATM ${pct(c.atmIv)}${c.ivDiff != null ? ` (<span class="${c.ivDiff >= 0 ? 'down' : 'up'}">${pt(c.ivDiff)}</span>, ${Math.abs(c.ivDiff) < 0.005 ? '비슷함' : c.ivDiff > 0 ? 'ATM보다 비쌈' : 'ATM보다 쌈'})` : ''}`),
    _row(4, '기대 변동폭 (1σ)', `±${usd(c.em.abs)} (±${pct(c.em.pct)}), <b>${kTxt(c.em.lo)} ~ ${kTxt(c.em.hi)}</b>. 행사가는 그 <b>${c.em.inside ? '안' : '밖'}</b>입니다.`),
    _row(5, '만기 내가격 확률', `${itmWord} 끝날 확률 약 <b>${pct(c.probItm, 0)}</b>`),
    _row(6, '델타', `지금 <b>${dl(c.delta)}</b> · 현재가 +${pct(OC.move, 0)}(${usd(c.spot + c.moveAbs)})면 ${dl(c.deltaUp)} · −${pct(OC.move, 0)}(${usd(c.spot - c.moveAbs)})면 ${dl(c.deltaDown)}`),
    _row(7, 'IV가 움직이면 (계약 하나)', `IV 1포인트당 <b>${usd(c.vega.perPoint)}</b> · IV +10포인트면 <b class="up">${usdS(c.vega.up10)}</b> · −10포인트면 <b class="down">${usdS(c.vega.down10)}</b>
      <div style="font-size:12px;color:var(--text3)">산 사람 기준입니다. 판 사람은 부호가 반대입니다. 실적 뒤 IV가 빠질 때 이 손익이 먼저 납니다.</div>`),
  ].join('');
  return `<div class="jd-term-summary"><b>${name}</b> · 현재가 ${usd(c.spot)}</div>
    <div>${rows}</div>
    ${_fairHtml(c)}
    <div class="jd-hint">블랙숄즈(금리 5%, 배당 제외)로 계산합니다. 내가격 확률은 시장 IV가 맞다고 볼 때의 값입니다. 공정가는 같은 식에 IV 대신 실제로 움직인 폭(실현변동성)을 넣은 값이라, 앞으로도 그만큼 움직인다는 가정입니다.</div>`;
}

function _fairHtml(c) {
  const bars = [
    { label: '최근 21일 움직임', sig: c.rv21, v: c.fair21, color: 'var(--teal, #2dd4bf)' },
    { label: c.marketFromQuote ? '시장 중간가' : '시장 IV로 계산', sig: c.iv, v: c.market, color: 'var(--text1)' },
    { label: '최근 1년 움직임', sig: c.rv1y, v: c.fair1y, color: 'var(--amber)' },
  ];
  const max = Math.max(...bars.map(b => b.v ?? 0), 1e-9);
  const rowsHtml = bars.map(b => `<div style="display:flex;align-items:center;gap:8px;margin:4px 0;font-size:13px">
      <div style="width:120px;color:var(--text2)">${b.label}</div>
      <div style="width:52px;text-align:right;color:var(--text3);font-family:var(--mono)">${pct(b.sig, 0)}</div>
      <div style="flex:1;display:flex;align-items:center;gap:6px">
        ${b.v != null ? `<div style="height:14px;width:${Math.max(2, (b.v / max) * 100).toFixed(1)}%;max-width:calc(100% - 64px);background:${b.color};opacity:.75;border-radius:2px"></div>
        <b style="font-family:var(--mono)">${usd(b.v)}</b>` : '<span style="color:var(--text3)">종가가 모자라 비움</span>'}
      </div></div>`).join('');
  const v = c.verdict;
  const d = (x) => x ? `${x.diff >= 0 ? '+' : ''}${(x.diff * 100).toFixed(0)}%` : '—';
  const side = (x) => ({ rich: '시장가가 비쌈', cheap: '시장가가 쌈', fair: '비슷함' }[x?.side] ?? '—');
  const text = {
    rich:  `시장가가 실제 움직임으로 계산한 값보다 비쌉니다 (21일 기준 ${d(v.rv21)}, 1년 기준 ${d(v.rv1y)}). 파는 쪽에 유리한 가격입니다.`,
    cheap: `시장가가 실제 움직임으로 계산한 값보다 쌉니다 (21일 기준 ${d(v.rv21)}, 1년 기준 ${d(v.rv1y)}). 사는 쪽에 유리한 가격입니다.`,
    fair:  `시장가가 실제 움직임으로 계산한 값과 비슷합니다 (21일 기준 ${d(v.rv21)}, 1년 기준 ${d(v.rv1y)}).`,
    mixed: `기준에 따라 엇갈립니다. 21일 기준 ${d(v.rv21)}(${side(v.rv21)}), 1년 기준 ${d(v.rv1y)}(${side(v.rv1y)})입니다. 최근 한 달이 1년 평균보다 ${c.rv21 > c.rv1y ? '많이 움직였습니다' : '조용했습니다'}.`,
    none:  '종가가 모자라 공정가를 계산하지 못했습니다.',
  }[v.key];
  return `<div style="margin-top:12px">
    <div style="font-size:13px;font-weight:600;color:var(--text1);margin-bottom:4px">공정가: 얼마나 움직이느냐에 따라</div>
    ${rowsHtml}
    <div class="jd-note" style="margin-top:8px;font-size:13px">${esc(text)}</div>
  </div>`;
}
