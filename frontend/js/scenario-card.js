// ============================================
// scenario-card.js — 라이브 탭 '0DTE 베팅 시나리오' 카드
//
// 카드와 채점은 Railway(scenario-runner.js)가 만든다: 09:35 ET 고정, 1분마다 상태 갱신, 마감 뒤 D1 저장.
//   GET /api/scenario/0dte   → { date, card, state, live, score }
//   GET /api/scenario-log    → 지난 채점
// 여기서는 그리기만 하고, "지금 신호"만 1분 시계열(/api/timeseries)로 직접 다시 계산해 서버보다 빨리 보여 준다.
// 신호 규칙은 railway/scenario-0dte.js 의 slopeAt·signalOf 와 같다 (기준 바꾸면 둘 다 바꿀 것).
// ============================================

export const SC_RULE = { vixTh: 0.3, slopeMin: 15 };

export function slopeOf(series, nowMs = Date.now(), minutes = SC_RULE.slopeMin) {
  const pts = (series ?? []).map(p => ({ t: Date.parse(p.ts), spy: p.spy, vix: p.vix }))
    .filter(p => p.t <= nowMs && p.spy > 0 && p.vix > 0).sort((a, b) => a.t - b.t);
  if (pts.length < 2) return null;
  const last = pts[pts.length - 1];
  if (nowMs - last.t > 5 * 60_000) return null;
  const cut = last.t - minutes * 60_000;
  let base = null;
  for (const p of pts) { if (p.t <= cut) base = p; else break; }
  if (!base || cut - base.t > 5 * 60_000) return null;
  return { dVix: +(last.vix - base.vix).toFixed(2), dSpy: +(last.spy - base.spy).toFixed(2), spy: last.spy, vix: last.vix };
}

export function signalOf(slope, th = SC_RULE.vixTh) {
  if (!slope) return { mode: null, dir: null, ivDir: null };
  if (slope.dVix <= -th) { const alt = slope.dSpy <= 0; return { ivDir: 'down', mode: alt ? 'alt' : 'base', dir: alt ? 'down' : 'up' }; }
  if (slope.dVix >= th)  { const alt = slope.dSpy >= 0; return { ivDir: 'up',   mode: alt ? 'alt' : 'base', dir: alt ? 'up' : 'down' }; }
  return { mode: null, dir: null, ivDir: null };
}

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const px = v => (v == null || !isFinite(v)) ? '—' : Number(v).toFixed(Number.isInteger(+v) ? 0 : 2);
const sgn = (v, d = 2) => v == null ? '—' : `${v >= 0 ? '+' : ''}${Number(v).toFixed(d)}`;
const m$ = v => v == null ? '—' : `$${Math.abs(v) >= 10 ? Math.abs(v).toFixed(0) : Math.abs(v).toFixed(1)}M`;
export function etTime(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false });
}
const dirKo = d => d === 'up' ? '위' : d === 'down' ? '아래' : '—';
const modeKo = m => m === 'base' ? '기본' : m === 'alt' ? '대체' : '—';

function _etMin(nowMs) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false })
    .formatToParts(new Date(nowMs)).map(x => [x.type, x.value]));
  return (Number(p.hour) % 24) * 60 + Number(p.minute);
}
function _etDate(nowMs) {
  return new Date(nowMs).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
}

// 지금 신호 문장
export function signalLine(sig, slope, card) {
  if (!slope) return { cls: 'muted', text: 'VIX·SPY 15분 변화를 계산할 시세가 아직 모자랍니다' };
  const head = `VIX 15분 ${sgn(slope.dVix)} · SPY ${sgn(slope.dSpy)}`;
  if (!sig.mode) return { cls: 'muted', text: `${head} → VIX 변화가 ${SC_RULE.vixTh} 미만이라 신호 없음` };
  const t = sig.dir === 'up' ? card?.upper?.strike : card?.lower?.strike;
  const why = sig.mode === 'base'
    ? (sig.ivDir === 'down' ? 'VIX 하락에 SPY가 오름' : 'VIX 상승에 SPY가 내림')
    : (sig.ivDir === 'down' ? 'VIX가 빠지는데 SPY가 안 오름' : 'VIX가 오르는데 SPY가 안 내림');
  return { cls: sig.dir === 'up' ? 'up' : 'down',
    text: `${head} → ${why}: ${modeKo(sig.mode)} 시나리오, ${dirKo(sig.dir)} 목표 ${t != null ? px(t) : '—'}` };
}

// rec: /api/scenario/0dte, series: /api/timeseries series, log: /api/scenario-log items
export function renderZeroDteCard(el, rec, series, log = [], nowMs = Date.now()) {
  if (!el) return;
  const today = _etDate(nowMs);
  const min = _etMin(nowMs);
  if (!rec || rec.error || rec.date !== today || !rec.card) {
    const msg = min < 9 * 60 + 35 ? '카드는 09:35 ET(한국 시간 23:35, 서머타임 22:35)에 고정됩니다.'
      : '오늘 카드가 아직 없습니다. 0DTE 체인이 들어오면 1분 안에 생깁니다.';
    el.innerHTML = `<div class="sc-wrap"><div class="sc-muted">${esc(msg)}</div>${_rulesHtml()}${_logHtml(log)}</div>`;
    return;
  }
  const c = rec.card, st = rec.state ?? {}, live = rec.live ?? {};
  const slope = slopeOf(series, nowMs) ?? live.slope ?? null;
  const sig = rec.score ? { mode: null, dir: null } : signalOf(slope);
  const sl = rec.score ? { cls: 'muted', text: '장이 끝났습니다. 아래에 오늘 채점이 있습니다.' } : signalLine(sig, slope, c);
  const on = d => sig.dir === d ? ' sc-on' : '';
  const pin = st.pin13 ?? null;
  const livePin = live.pin ?? null;
  const pinText = pin
    ? (pin.noPin || pin.strike == null ? '13:00 판정: 현재가 근처가 음감마라 피닝 없음 (범위 확대 쪽)' : `13:00 판정: ${px(pin.strike)}`)
    : (min >= 13 * 60 ? '13:00 판정 대기' : `13:00에 정합니다${livePin ? ` (지금 후보 ${livePin.noPin || livePin.strike == null ? '없음' : px(livePin.strike)})` : ''}`);

  el.innerHTML = `
  <div class="sc-wrap">
    <div class="sc-meta">${esc(c.date)} · ${etTime(c.fixedAt)} ET 고정 · SPY ${px(c.spot0)} · 0DTE ATM IV ${(c.atmIv * 100).toFixed(1)}%</div>
    <div class="sc-grid">
      <div class="sc-box">
        <div class="sc-lab">1σ 범위 (09:35 고정)</div>
        <div class="sc-val">${px(c.band.lo)} ~ ${px(c.band.hi)}</div>
        <div class="sc-sub">±${(c.sigmaPct * 100).toFixed(2)}% · 지금 남은 범위 ${live.band ? `${px(live.band.lo)} ~ ${px(live.band.hi)}` : '—'}</div>
      </div>
      <div class="sc-box${on('up')}">
        <div class="sc-lab">위 목표 · VIX 하락 때</div>
        <div class="sc-val up">${c.upper ? px(c.upper.strike) : '범위 안에 없음'}</div>
        <div class="sc-sub">${c.upper ? `IV 1pt 하락 때 딜러 ${c.upper.vannaM >= 0 ? '매수' : '매도'} ${m$(c.upper.vannaM)}` : '—'}</div>
      </div>
      <div class="sc-box${on('down')}">
        <div class="sc-lab">아래 목표 · VIX 상승 때</div>
        <div class="sc-val down">${c.lower ? px(c.lower.strike) : '범위 안에 없음'}</div>
        <div class="sc-sub">${c.lower ? `IV 1pt 상승 때 딜러 ${c.lower.vannaM >= 0 ? '매도' : '매수'} ${m$(c.lower.vannaM)}` : '—'}</div>
      </div>
      <div class="sc-box">
        <div class="sc-lab">오후 피닝 (13:00 ET 이후)</div>
        <div class="sc-val">${pin && !pin.noPin && pin.strike != null ? px(pin.strike) : '—'}</div>
        <div class="sc-sub">${esc(pinText)}</div>
      </div>
    </div>
    <div class="sc-signal ${sl.cls}">${esc(sl.text)}</div>
    <div class="sc-track">${_trackHtml(st, c)}</div>
    ${rec.score ? _scoreHtml(rec.score) : ''}
    ${_rulesHtml()}
    <div class="sc-muted" style="margin-top:6px">OI는 장 시작 값으로 하루 고정, IV·그릭스는 15분마다, VIX·SPY는 1분마다 반영합니다. 체인 ${etTime(live.chainAt ?? c.chainAt)} ET.</div>
    ${_logHtml(log)}
  </div>`;
}

function _trackHtml(st, c) {
  const parts = [];
  if (!st.entry) parts.push('아직 진입 신호 없음');
  else {
    const t = st.entry.dir === 'up' ? c.upper?.strike : c.lower?.strike;
    parts.push(`진입 ${etTime(st.entry.ts)} ${modeKo(st.entry.mode)}·${dirKo(st.entry.dir)} (SPY ${px(st.entry.spy)}, 목표 ${px(t)})`);
    parts.push(st.hit ? `목표 도달 ${etTime(st.hit.ts)}` : '목표 미도달');
    parts.push(st.switch ? `전환 ${etTime(st.switch.ts)} → ${modeKo(st.switch.mode)}·${dirKo(st.switch.dir)} (SPY ${px(st.switch.spy)}, ${st.switch.kind === 'alt' ? 'VIX는 맞는데 가격이 반대' : 'VIX 방향이 뒤집힘'})` : '전환 없음');
  }
  return parts.map(esc).join(' · ');
}

function _scoreHtml(s) {
  const rows = [
    ['첫 진입', s.entry ? `${etTime(s.entry.ts)} ${modeKo(s.entry.mode)}·${dirKo(s.entry.dir)}` : '없음'],
    ['목표 도달', s.entry ? (s.hit ? `${px(s.target)} 도달 ${etTime(s.hitAt)}` : `${px(s.target)} 못 감 (최대 ${sgn(s.entryMaxFav)})`) : '—'],
    ['전환 신호', s.switchAt ? `${etTime(s.switchAt)} SPY ${px(s.switchSpy)}` : '없음'],
    ['전환 뒤 남은 움직임', s.afterSwitch ? `${dirKo(s.afterSwitch.dir)} 최대 ${sgn(s.afterSwitch.maxFav)}, 종가까지 ${sgn(s.afterSwitch.toClose)}` : '—'],
    ['피닝', s.pin13 != null ? `${px(s.pin13)} · 종가 ${sgn(s.closeVsPin)}` : '피닝 없음'],
  ];
  return `<div class="sc-score"><div class="sc-lab">오늘 채점 · 종가 ${px(s.close)}</div>
    ${rows.map(([a, b]) => `<div class="sc-row"><span>${esc(a)}</span><b>${esc(b)}</b></div>`).join('')}</div>`;
}

function _rulesHtml() {
  return `<details class="sc-rules"><summary>규칙</summary>
    <div>· 기본 = 딜러가 콜을 사고 풋을 판 쪽. VIX가 15분에 ${SC_RULE.vixTh} 이상 빠지고 SPY가 오르면 위 목표로 (VIX가 오르고 SPY가 내리면 아래 목표로).</div>
    <div>· 대체 = 반대 포지션. VIX가 빠지는데 SPY가 안 오르면 아래 목표로 (VIX가 오르는데 SPY가 안 내리면 위로).</div>
    <div>· 들고 있는 방향과 반대 신호가 나오면 그게 청산·전환 신호입니다.</div>
    <div>· 목표 = 09:35 1σ 범위 안에서 |바나 × 순OI|가 가장 큰 행사가. 피닝 = 13:00에 남은 범위 안 양감마 최대 행사가.</div>
  </details>`;
}

function _logHtml(log) {
  const items = (log ?? []).filter(x => x?.score).slice(0, 10);
  if (!items.length) return '';
  const hits = items.filter(x => x.score.entry).map(x => x.score.hit);
  const rate = hits.length ? `${hits.filter(Boolean).length}/${hits.length}` : '—';
  return `<div class="sc-log"><div class="sc-lab">지난 채점 (최근 ${items.length}일, 첫 진입 목표 도달 ${rate})</div>
  <div class="jd-table-wrap"><table class="data-table sc-table"><thead><tr><th>날짜</th><th>진입</th><th>도달</th><th>전환</th><th>전환 뒤 최대</th><th>피닝−종가</th></tr></thead><tbody>
  ${items.map(x => { const s = x.score; return `<tr><td>${esc(x.date.slice(5))}</td>
    <td>${s.entry ? `${etTime(s.entry.ts)} ${modeKo(s.entry.mode)}·${dirKo(s.entry.dir)}` : '없음'}</td>
    <td>${s.entry ? (s.hit ? `○ ${etTime(s.hitAt)}` : '×') : '—'}</td>
    <td>${s.switchAt ? etTime(s.switchAt) : '—'}</td>
    <td>${s.afterSwitch ? sgn(s.afterSwitch.maxFav) : '—'}</td>
    <td>${s.closeVsPin != null ? sgn(s.closeVsPin) : '—'}</td></tr>`; }).join('')}
  </tbody></table></div></div>`;
}
