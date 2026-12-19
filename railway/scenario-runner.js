// ─────────────────────────────────────────────────────────────────
// scenario-runner.js — 0DTE 시나리오 카드를 장중 1분마다 갱신하고 마감 뒤 채점해 D1에 남긴다
//
//   KV  scenario:0dte   { date, card, state, live, score }  (라이브 탭이 읽음)
//   D1  scenario_log    kind='0dte' 행 하나/일  (POST /d1/scenario-log)
//
// 입력: vanna_analyzer.getLatest0dte() (15분마다 새 체인), ts:market 링버퍼 (1분 SPY·VIX)
// KV 쓰기는 상태가 바뀔 때와 5분마다만 한다 (하루 100번 안팎).
// ─────────────────────────────────────────────────────────────────
import { kvGet, kvPut, getLatest0dte } from './vanna_analyzer.js';
import {
  S0, buildCard, pinPick, slopeAt, signalOf, initState, stepState, scoreDay, sessionCloseMs, bandAt,
} from './scenario-0dte.js';

const KEY = 'scenario:0dte';
const WRITE_EVERY_MS = 5 * 60_000;

let _rec = null;
let _lastWrite = 0;
let _busy = false;
export function _resetScenarioRunner() { _rec = null; _lastWrite = 0; _busy = false; }

function _etParts(nowMs) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  const p = Object.fromEntries(f.formatToParts(new Date(nowMs)).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, min: (Number(p.hour) % 24) * 60 + Number(p.minute) };
}

// opts: { nowMs, spy (현재가), postLog(payload) → Promise }
//   deps는 테스트용 (KV·체인 바꿔 끼우기)
export async function scenarioTick({ nowMs = Date.now(), spy = null, postLog = null,
  deps = { kvGet, kvPut, getChain: getLatest0dte } } = {}) {
  if (_busy) return;
  _busy = true;
  try {
    const { date, min } = _etParts(nowMs);
    if (min < S0.fixMin) return;
    const closeMs = sessionCloseMs(date);

    if (!_rec || _rec.date !== date) {
      const saved = await deps.kvGet(KEY);
      _rec = saved?.date === date ? saved : null;
    }
    if (_rec?.score) return;                       // 오늘 채점까지 끝남

    const chain = deps.getChain();
    const chainOk = chain?.expiry === date && chain.strikes?.length;
    let dirty = false;

    // 1. 09:35 카드 고정 (그 뒤 처음 도는 때)
    if (!_rec) {
      if (!chainOk || nowMs >= closeMs) return;
      const px = spy > 0 ? spy : chain.spot;
      const card = buildCard({ strikes: chain.strikes, spot: px, atmIv: chain.atmIv, nowMs, closeMs, date, expiry: chain.expiry });
      if (!card) return;
      card.chainAt = chain.updatedAt;
      _rec = { date, card, state: initState(), live: null, score: null };
      dirty = true;
      console.log(`[scenario] 0DTE 카드 고정 ${date} 범위 ${card.band.lo}~${card.band.hi} 위 ${card.upper?.strike} 아래 ${card.lower?.strike}`);
    }

    // 2. 1분 갱신: VIX·SPY 15분 변화 → 신호 → 상태
    const series = (await deps.kvGet('ts:market')) ?? [];
    const slope = slopeAt(series, nowMs);
    const sig = signalOf(slope);
    const px = slope?.spy ?? (spy > 0 ? spy : null);
    if (px > 0 && nowMs < closeMs) {
      const before = JSON.stringify([_rec.state.entry, _rec.state.hit, _rec.state.switch]);
      _rec.state = stepState(_rec.state, _rec.card, { ts: new Date(nowMs).toISOString(), spy: px }, sig);
      if (JSON.stringify([_rec.state.entry, _rec.state.hit, _rec.state.switch]) !== before) dirty = true;
    }

    // 피닝 후보: 새 체인 IV로 매번 (OI는 장 시작 값)
    const pin = chainOk && px > 0 ? pinPick(chain.strikes, px, chain.atmIv, nowMs, closeMs) : (_rec.live?.pin ?? null);
    if (min >= S0.pinMin && !_rec.state.pin13 && pin) {
      _rec.state = { ..._rec.state, pin13: { ts: new Date(nowMs).toISOString(), strike: pin.strike, noPin: pin.noPin } };
      dirty = true;
    }
    const nowBand = px > 0 ? bandAt(px, _rec.card.atmIv, nowMs, closeMs) : null;
    _rec.live = {
      ts: new Date(nowMs).toISOString(), spy: px, slope, signal: sig, pin,
      band: nowBand ? { lo: +nowBand.lo.toFixed(2), hi: +nowBand.hi.toFixed(2) } : null,
      chainAt: chain?.updatedAt ?? null,
    };

    // 3. 마감 뒤 채점 → D1
    if (nowMs >= closeMs) {
      const closeSpy = _closeFrom(series, closeMs) ?? px;
      _rec.score = scoreDay(_rec.state, _rec.card, closeSpy);
      dirty = true;
      if (postLog) {
        try {
          await postLog({ date, kind: '0dte', card: _rec.card, score: _rec.score, state: _rec.state });
          console.log(`[scenario] 0DTE 채점 저장 ${date} 진입 ${_rec.score.entry?.dir ?? '없음'} 적중 ${_rec.score.hit}`);
        } catch (e) {
          console.warn('[scenario] D1 저장 실패:', e.message);
        }
      }
    }

    if (dirty || nowMs - _lastWrite >= WRITE_EVERY_MS) {
      await deps.kvPut(KEY, _rec);
      _lastWrite = nowMs;
    }
  } catch (e) {
    console.warn('[scenario] tick 실패:', e.message);
  } finally {
    _busy = false;
  }
}

// 마감 시각 이전 마지막 SPY
function _closeFrom(series, closeMs) {
  let last = null;
  for (const p of series ?? []) {
    const t = Date.parse(p.ts);
    if (t <= closeMs && p.spy > 0) last = p.spy;
  }
  return last;
}
