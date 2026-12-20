// ============================================
// stock-scenario.js — 조회 탭 '종목 베팅 시나리오'
//
// 마켓 탭(지수)과 같은 계산을 조회한 종목 체인에 쓴다. 만기마다 거래 수준을 따로 판정해
// 통과한 것만 카드로 보여 준다 (기준: scenario-engine.js GATE).
//   0DTE  — 조회 시점의 범위·위아래 목표·피닝만. 종목마다 1분 추적은 크레딧이 많이 들어 채점 없음
//   주간  — 마켓 탭과 같은 규칙, 그 종목 종가로 채점 (scenario_log kind 'weekly:SYM')
//   월간  — VIX 만기 위치 유형 A/B 규칙. 통계는 S&P 500 기준이라 '지수 통계'로 표시 ('monthly:SYM')
// 데이터는 조회 응답(body: spot, expirations, closes) 그대로. 크레딧을 더 쓰지 않는다.
// ============================================
import { CF_API } from './config.js';
import { analyze } from './judge-engine.js';
import { loadMarketContext } from './tabs/judge.js';
import { toJudgeTicker } from './tabs/stock-judge.js';
import {
  GATE, avgDollarVolume, pickStockExpiries, expiryGate, sessionLeftFrac, zeroDteLevels,
  weeklyCard, weeklyProgress, weekStart, monthEndScenario, monthCalendar, pendingMonth, tradingDaysLeft, isTradingDay,
} from './scenario-engine.js';
import { weeklyHtml, monthlyHtml, saveScenarioLog, getScenarioJson } from './scenario-section.js';
import { SC_RULE } from './scenario-card.js';

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const KIND_KO = { '0dte': '0DTE', weekly: '주간', monthly: '월간' };
const md = s => s ? `${Number(s.slice(5, 7))}/${Number(s.slice(8, 10))}` : '—';

function _etNow() {
  const now = Date.now();
  const today = new Date(now).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false })
    .formatToParts(new Date(now)).map(x => [x.type, x.value]));
  return { now, today, min: (Number(p.hour) % 24) * 60 + Number(p.minute) };
}

let _token = 0;

// el: 카드 본문, body: 조회 응답, symbol: 티커
export async function renderStockScenario(el, body, symbol) {
  if (!el) return;
  const token = ++_token;
  el.innerHTML = `<div class="loading"><div class="spinner"></div>Loading…</div>`;
  try {
    const { now, today, min } = _etNow();
    const afterClose = isTradingDay(today) && min >= 16 * 60;
    const spot = Number(body?.spot);
    const exps = body?.expirations ?? {};
    const t = toJudgeTicker(symbol, spot, exps);
    const [mk, daily] = await Promise.all([
      loadMarketContext().catch(() => null),
      getScenarioJson(`${CF_API}/api/v2/spy-daily?days=100`),
    ]);
    if (token !== _token) return;
    const closes = (body?.closes ?? []).filter(r => r?.close > 0);
    const m = mk?.ctxBase ? analyze(t, { ...mk.ctxBase, nowMs: now, closes: closes.length ? closes.map(r => r.close) : null }) : null;
    const adv = avgDollarVolume(closes);
    const pick = pickStockExpiries(exps, today, { afterClose });

    // 1~3. 만기별 판정
    const gates = [];
    if (pick.zero) gates.push(expiryGate('0dte', pick.zero, exps[pick.zero], spot, sessionLeftFrac(pick.zero, now), adv, now));
    else gates.push({ kind: '0dte', date: null, pass: false, missing: true, why: isTradingDay(today) && !afterClose ? '오늘 만기가 없는 종목' : '오늘 장이 아님' });
    if (pick.weekly) gates.push(expiryGate('weekly', pick.weekly, exps[pick.weekly], spot, Math.max(tradingDaysLeft(pick.wDay, pick.weekly, pick.wDay === today && afterClose), 1), adv, now));
    else gates.push({ kind: 'weekly', date: null, pass: false, missing: true, why: '이번 주 주간 만기가 없는 종목' });
    if (pick.monthly) gates.push(expiryGate('monthly', pick.monthly, exps[pick.monthly], spot, Math.max(tradingDaysLeft(today, pick.monthly, afterClose), 1), adv, now));
    else gates.push({ kind: 'monthly', date: null, pass: false, missing: true, why: '월물 만기가 체인에 없음' });

    // 종목 종가 + VIX (월말 하락 신호·주간 전환용)
    const vixOf = new Map((daily?.items ?? []).map(r => [r.date, r.vix]));
    const rows = closes.map(r => ({ date: r.date, close: r.close, vix: vixOf.get(r.date) ?? null }));

    const blocks = [];
    const g0 = gates[0], gw = gates[1], gm = gates[2];
    if (g0.pass) blocks.push(_weakHtml(g0) + _zeroHtml(zeroDteLevels(t, g0.date, now), symbol));
    if (gw.pass && m) blocks.push(_weakHtml(gw) + await _weekly(symbol, t, m, today, min, now, pick, rows, afterClose));
    if (gm.pass) blocks.push(_weakHtml(gm) + await _monthly(symbol, m, today, pick, rows));
    if (token !== _token) return;

    const showFailed = today < GATE.showFailedUntil;
    const failed = gates.filter(g => !g.pass);
    const failedHtml = failed.length && (showFailed || !blocks.length) ? _gateHtml(failed, showFailed) : '';
    el.innerHTML = `<div class="sc-wrap">
      <div class="sc-meta">${esc(symbol)} ${spot} · 표시 기준 ${gates.map(g => `${KIND_KO[g.kind]} ${g.pass ? (g.weak ? '통과(딜러 영향 약함)' : '통과') : g.missing ? '만기 없음' : '미달'}`).join(' · ')}${adv ? ` · 20일 평균 거래대금 $${(adv / 1e9).toFixed(2)}B` : ''}</div>
      ${blocks.length ? blocks.join('<div style="height:14px"></div>') : (showFailed ? '' : '<div class="sc-muted">옵션 거래가 기준에 못 미쳐 시나리오를 표시하지 않습니다.</div>')}
      ${failedHtml}
    </div>`;
  } catch (e) {
    console.warn('[stock-scenario] 실패', e);
    if (token === _token) el.innerHTML = `<div class="jd-status jd-err" style="padding:12px 16px">시나리오를 만들지 못했습니다: ${esc(e.message)}</div>`;
  }
}

// 헤지 규모가 거래대금에 비해 작은 만기: 카드는 보여 주되 표시만
function _weakHtml(g) {
  if (!g?.weak || g.ratio == null) return '';
  return `<div class="sc-meta"><span class="sc-tag warn">${KIND_KO[g.kind]} 딜러 영향 약함 · 헤지 ÷ 거래대금 ${(g.ratio * 100).toFixed(2)}% (기준 ${+(GATE.gexAdvPct * 100).toFixed(2)}%)</span> 딜러 헤지가 거래대금에 비해 작아서, 레벨이 덜 들어맞을 수 있어요.</div>`;
}

function _gateHtml(failed, withNumbers) {
  const rows = failed.map(g => {
    if (g.missing) return `<div class="sc-row"><span>${KIND_KO[g.kind]}</span><b>${esc(g.why)}</b></div>`;
    if (!withNumbers) return `<div class="sc-row"><span>${KIND_KO[g.kind]} ${md(g.date)}</span><b>기준 미달</b></div>`;
    const bad = g.checks.filter(c => c.pass === false).map(c => `${c.label} ${c.text}`);
    const ok = g.checks.filter(c => c.pass !== false).map(c => `${c.label} ${c.text}`);
    return `<div class="sc-row" style="display:block"><span>${KIND_KO[g.kind]} ${md(g.date)} · 미달</span>
      <div style="font-size:12px;color:var(--text2);margin-top:2px">${esc(bad.join(' · '))}</div>
      <div style="font-size:12px;color:var(--text3)">${esc(ok.join(' · '))}</div></div>`;
  }).join('');
  return `<div class="sc-score"><div class="sc-lab">표시하지 않은 만기${withNumbers ? ` (${md(GATE.showFailedUntil)}까지는 문턱 조정을 위해 수치를 보여 드립니다)` : ''}</div>${rows}</div>`;
}

function _zeroHtml(c, symbol) {
  if (!c) return '';
  const px = v => v == null ? '—' : Number(v).toFixed(2);
  return `
  <div class="sc-scen-title">0DTE · ${md(c.date)} (조회 시점 카드, 자동 채점 없음)</div>
  <div class="sc-meta">${esc(symbol)} ${c.spot} · 0DTE ATM IV ${(c.atmIv * 100).toFixed(1)}%</div>
  <div class="sc-grid">
    <div class="sc-box"><div class="sc-lab">남은 1σ 범위</div><div class="sc-val">${px(c.band.lo)} ~ ${px(c.band.hi)}</div><div class="sc-sub">±${(c.sigmaPct * 100).toFixed(2)}%</div></div>
    <div class="sc-box"><div class="sc-lab">위 목표 · IV 하락 때</div><div class="sc-val up">${c.upper ? px(c.upper.strike) : '—'}</div><div class="sc-sub">${c.upper ? `IV 1pt 하락 때 딜러 ${c.upper.vannaM >= 0 ? '매수' : '매도'} $${Math.abs(c.upper.vannaM)}M` : '범위 안에 없음'}</div></div>
    <div class="sc-box"><div class="sc-lab">아래 목표 · IV 상승 때</div><div class="sc-val down">${c.lower ? px(c.lower.strike) : '—'}</div><div class="sc-sub">${c.lower ? `IV 1pt 상승 때 딜러 ${c.lower.vannaM >= 0 ? '매도' : '매수'} $${Math.abs(c.lower.vannaM)}M` : '범위 안에 없음'}</div></div>
    <div class="sc-box"><div class="sc-lab">피닝 (양감마 최대)</div><div class="sc-val">${c.pin ? px(c.pin.strike) : '—'}</div><div class="sc-sub">${c.noPin ? '현재가 근처가 음감마라 피닝 없음' : `GEX $${c.pin.gexM}M`}</div></div>
  </div>
  <div class="sc-muted" style="margin-top:6px">신호는 지수와 같은 규칙(VIX 15분 ${SC_RULE.vixTh} 이상 + 가격 반응)이지만, 종목은 자기 IV를 따로 움직이므로 VIX는 참고로만 보세요. 다시 보려면 '새로 받기'.</div>`;
}

async function _weekly(symbol, t, m, today, min, now, pick, rows, afterClose) {
  const kind = `weekly:${symbol}`;
  const log = (await getScenarioJson(`${CF_API}/api/scenario-log?kind=${encodeURIComponent(kind)}&limit=8`))?.items ?? [];
  const wk = weekStart(pick.wDay);
  let card = log.find(x => x.date === wk)?.card ?? null;
  let preview = false;
  if (!card) {
    card = weeklyCard(t, m, pick.wDay, now, { afterClose: pick.wDay === today && afterClose });
    if (card) card.symbol = symbol;
    const canFix = card && (today > wk || (today === wk && min >= 9 * 60 + 35));
    if (canFix) {
      const r = await saveScenarioLog({ date: wk, kind, fix: true, card });
      if (r?.changed === 0) {
        const again = (await getScenarioJson(`${CF_API}/api/scenario-log?kind=${encodeURIComponent(kind)}&limit=8`))?.items ?? [];
        card = again.find(x => x.date === wk)?.card ?? card;
      } else if (r?.ok) log.unshift({ date: wk, kind, card });
    } else preview = true;
  }
  for (const it of log) {
    if (it.score || !it.card) continue;
    const p = weeklyProgress(it.card, rows);
    if (p?.complete) { it.score = p; saveScenarioLog({ date: it.date, kind, card: it.card, score: p }); }
  }
  if (!card) return '';
  return weeklyHtml({ wCard: card, wPreview: preview, wProg: weeklyProgress(card, rows), weekly: log, ratio: null, label: `${symbol} ` });
}

async function _monthly(symbol, m, today, pick, rows) {
  const kind = `monthly:${symbol}`;
  const cal = pick.cal;
  const log = (await getScenarioJson(`${CF_API}/api/scenario-log?kind=${encodeURIComponent(kind)}&limit=6`))?.items ?? [];
  let card = log.find(x => x.date === cal.weekMon)?.card ?? null;
  if (!card) {
    card = { cal, symbol, fixedDay: today,
      levels: m ? { callWall: m.callWall, putPeak: m.putPeak, flip: m.flip, spot: m.spot } : null };
    if (today >= cal.weekMon) {
      const r = await saveScenarioLog({ date: cal.weekMon, kind, fix: true, card });
      if (r?.changed === 0) {
        const again = (await getScenarioJson(`${CF_API}/api/scenario-log?kind=${encodeURIComponent(kind)}&limit=6`))?.items ?? [];
        card = again.find(x => x.date === cal.weekMon)?.card ?? card;
      } else if (r?.ok) log.unshift({ date: cal.weekMon, kind, card });
    }
  }
  for (const it of log) {
    if (it.score || !it.card?.cal) continue;
    const c = it.card.cal;
    const r = monthEndScenario(monthCalendar(Number(c.opex.slice(0, 4)), Number(c.opex.slice(5, 7)) - 1), rows, today);
    if (r.score.complete) { it.score = { ...r.score, scen: r.scen, aSwitch: r.aSwitch, bEntry: r.bEntry }; saveScenarioLog({ date: it.date, kind, card: it.card, score: it.score }); }
  }
  const mNow = monthEndScenario(cal, rows, today, { flipBelow: m?.position === 'below' });
  const pc = pendingMonth(today);
  const mPrev = pc ? monthEndScenario(pc, rows, today) : null;
  return monthlyHtml({ cal, mCard: card, mNow, mPrev, monthly: log, ratio: null, label: `${symbol} `, today,
    statsNote: '유형 A/B 반등 통계는 S&P 500 기준(지수 통계)입니다. 목표는 이 종목의 콜월·풋 OI 피크, 하락 신호는 이 종목 종가와 VIX로 봅니다.' });
}
