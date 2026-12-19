// 0DTE 시나리오 카드 테스트 — node railway/scenario-0dte.test.mjs (네트워크 없음)
import assert from 'node:assert/strict';
import {
  S0, yearsLeft, greeksAt, bandAt, buildCard, pinPick, slopeAt, signalOf,
  initState, stepState, scoreDay, sessionCloseMs,
} from './scenario-0dte.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ✓', name); }
  catch (e) { fail++; console.log('  ✗', name, '\n    ', e.message); }
}

const DATE = '2026-12-21';                       // 월요일, 표준시
const close = sessionCloseMs(DATE);               // 16:00 ET = 21:00Z
const at = (hh, mm) => Date.UTC(2026, 11, 21, hh + 5, mm);   // ET → UTC

t('마감 시각: 표준시 21:00Z, 서머타임 20:00Z, 조기 마감 18:00Z', () => {
  assert.equal(new Date(close).toISOString(), '2026-12-21T21:00:00.000Z');
  assert.equal(new Date(sessionCloseMs('2027-07-15')).toISOString(), '2027-07-15T20:00:00.000Z');
  assert.equal(new Date(sessionCloseMs('2026-12-24')).toISOString(), '2026-12-24T18:00:00.000Z');
});

t('남은 시간: 장 시작 6.5시간 = 1/252년, IV 12%면 SPY 727에서 ±5.5', () => {
  assert.ok(Math.abs(yearsLeft(at(9, 30), close) - 1 / 252) < 1e-9);
  const b = bandAt(727, 0.12, at(9, 30), close);
  assert.ok(Math.abs(b.width - 5.50) < 0.01, `width ${b.width}`);
  const b2 = bandAt(727, 0.12, at(12, 30), close);   // 3.5시간 남음
  assert.ok(Math.abs(b2.width - 4.03) < 0.02, `width ${b2.width}`);
});

t('바나 부호: 현재가 아래 행사가는 음수, 위는 양수 (표준식)', () => {
  const T = 1 / 252;
  assert.ok(greeksAt(727, 722, T, 0.12).vanna < 0);
  assert.ok(greeksAt(727, 732, T, 0.12).vanna > 0);
});

// 720~734 행사가. 731에 콜 OI, 723에 풋 OI를 크게
const strikes = [];
for (let k = 718; k <= 736; k++) {
  strikes.push({ strike: k, callOI: k === 731 ? 40000 : 2000, putOI: k === 723 ? 50000 : 2000, iv: 0.12 });
}

t('카드: 위 목표 731, 아래 목표 723, IV 하락 때 둘 다 딜러 매수', () => {
  const c = buildCard({ strikes, spot: 727, atmIv: 0.12, nowMs: at(9, 35), closeMs: close, date: DATE, expiry: DATE });
  assert.equal(c.upper.strike, 731);
  assert.equal(c.lower.strike, 723);
  assert.ok(c.upper.vannaM > 0, 'upper vannaM > 0');
  assert.ok(c.lower.vannaM > 0, 'lower vannaM > 0 (풋 판 딜러는 IV 하락 때 되산다)');
  assert.ok(c.band.lo < 723 && c.band.hi > 731);
});

t('피닝: 현재가 근처 순OI가 양수면 양감마 최대 행사가, 음수면 피닝 없음', () => {
  const pos = strikes.map(s => ({ ...s, callOI: s.strike === 728 ? 90000 : s.callOI }));
  const p = pinPick(pos, 727.4, 0.12, at(13, 0), close);
  assert.equal(p.strike, 728);
  assert.equal(p.noPin, false);
  const neg = strikes.map(s => ({ ...s, putOI: Math.abs(s.strike - 727) <= 1 ? 90000 : s.putOI }));
  const q = pinPick(neg, 727, 0.12, at(13, 0), close);
  assert.equal(q.noPin, true);
  assert.equal(q.strike, null);
});

const iso = ms => new Date(ms).toISOString();
function series(points) { return points.map(([hh, mm, spy, vix]) => ({ ts: iso(at(hh, mm)), spy, vix })); }

t('15분 기울기: 15분 전 값과 비교, 이력이 모자라면 null', () => {
  const s = series([[9, 40, 727, 16.0], [9, 50, 727.5, 15.9], [9, 55, 728.2, 15.6]]);
  const sl = slopeAt(s, at(9, 55));
  assert.equal(sl.dVix, -0.4);
  assert.equal(sl.dSpy, 1.2);
  assert.equal(slopeAt(s.slice(1), at(9, 55)), null);
});

t('신호: VIX↓+SPY↑ 기본 위, VIX↓+SPY 정체 대체 아래, VIX↑+SPY↑ 대체 위', () => {
  assert.deepEqual(signalOf({ dVix: -0.4, dSpy: 1 }), { ivDir: 'down', mode: 'base', dir: 'up' });
  assert.deepEqual(signalOf({ dVix: -0.4, dSpy: 0 }), { ivDir: 'down', mode: 'alt', dir: 'down' });
  assert.deepEqual(signalOf({ dVix: 0.35, dSpy: 0.2 }), { ivDir: 'up', mode: 'alt', dir: 'up' });
  assert.deepEqual(signalOf({ dVix: 0.35, dSpy: -0.5 }), { ivDir: 'up', mode: 'base', dir: 'down' });
  assert.equal(signalOf({ dVix: -0.2, dSpy: 1 }).mode, null);
});

t('상태: 기본 위 진입 → 731 도달 → 반대 신호에서 전환, 채점', () => {
  const card = buildCard({ strikes, spot: 727, atmIv: 0.12, nowMs: at(9, 35), closeMs: close, date: DATE, expiry: DATE });
  let st = initState();
  const up = { mode: 'base', dir: 'up' }, none = { mode: null, dir: null };
  st = stepState(st, card, { ts: iso(at(9, 55)), spy: 728 }, up);
  assert.equal(st.entry.dir, 'up');
  st = stepState(st, card, { ts: iso(at(10, 30)), spy: 731.2 }, none);
  assert.equal(st.hit.strike, 731);
  st = stepState(st, card, { ts: iso(at(11, 10)), spy: 730.5 }, { mode: 'alt', dir: 'down' });
  assert.equal(st.switch.kind, 'alt');
  st = stepState(st, card, { ts: iso(at(14, 0)), spy: 726.0 }, none);
  st = { ...st, pin13: { strike: 727 } };
  const sc = scoreDay(st, card, 726.5);
  assert.equal(sc.hit, true);
  assert.equal(sc.entryMaxFav, 3.2);
  assert.equal(sc.afterSwitch.dir, 'down');
  assert.equal(sc.afterSwitch.maxFav, 4.5);
  assert.equal(sc.afterSwitch.toClose, 4);
  assert.equal(sc.closeVsPin, -0.5);
});

t('상태: 신호가 없으면 진입도 채점 항목도 비어 있다', () => {
  let st = initState();
  st = stepState(st, null, { ts: iso(at(10, 0)), spy: 727 }, { mode: null, dir: null });
  const sc = scoreDay(st, null, 727.1);
  assert.equal(sc.entry, null);
  assert.equal(sc.hit, null);
  assert.equal(sc.afterSwitch, null);
});

t('기준값', () => {
  assert.equal(S0.vixTh, 0.3);
  assert.equal(S0.fixMin, 575);
});

// ── 하루 돌려 보기 (scenario-runner, 가짜 KV·체인) ──
const { scenarioTick, _resetScenarioRunner } = await import('./scenario-runner.js');
{
  _resetScenarioRunner();
  const kv = new Map();
  const ts = [];
  const logs = [];
  const deps = {
    kvGet: async k => (k === 'ts:market' ? ts : kv.get(k) ?? null),
    kvPut: async (k, v) => { kv.set(k, JSON.parse(JSON.stringify(v))); },
    getChain: () => ({ expiry: DATE, spot: 727, atmIv: 0.12, updatedAt: iso(at(9, 31)), strikes }),
  };
  // 09:30~16:00 1분 시계열: 10:00까지 VIX 하락·SPY 상승, 11:00부터 VIX 하락인데 SPY 정체
  const path = m => {          // m = 9:30부터 분
    if (m <= 30) return [727 + m * 0.05, 16.0 - m * 0.02];
    if (m <= 90) return [728.5 + (m - 30) * 0.05, 15.4];
    if (m <= 120) return [731.5, 15.4 - (m - 90) * 0.02];
    return [731.5 - (m - 120) * 0.02, 14.8];
  };
  for (let m = 0; m <= 395; m++) {
    const now = at(9, 30) + m * 60_000;
    if (now <= close) { const [spy, vix] = path(m); ts.push({ ts: iso(now), spy: +spy.toFixed(2), vix: +vix.toFixed(2) }); }
    await scenarioTick({ nowMs: now, spy: ts[ts.length - 1].spy, postLog: async p => logs.push(p), deps });
  }
  const rec = kv.get('scenario:0dte');
  t('러너: 09:35에 카드 고정, 진입·도달·전환·채점·D1 저장', () => {
    assert.equal(rec.date, DATE);
    assert.equal(rec.card.fixedAt, iso(at(9, 35)));
    assert.equal(rec.state.entry.dir, 'up');
    assert.equal(rec.state.entry.mode, 'base');
    assert.ok(rec.state.hit, '731 도달');
    assert.equal(rec.state.switch.kind, 'alt');
    assert.ok(rec.state.pin13, '13:00 피닝 기록');
    assert.ok(rec.score, '채점');
    assert.equal(logs.length, 1);
    assert.equal(logs[0].kind, '0dte');
  });
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
