// 만기별 EM 분포 차트 단위 테스트 — 실행: node frontend/js/em-chart.test.mjs
// 콜 미결제가 현재가 아래까지 많은 종목(상방 EM < 현재가 < 하방 EM으로 뒤집힘)과
// 다른 종목으로 바꿔 조회할 때도 차트 범위에 행사가가 들어오는지 본다
import { calcGreeks } from '../../railway/vanna_analyzer.js';

// 캔버스 없이 renderVannaDistChart를 부를 수 있게 최소한의 DOM 흉내
const fakeEl = () => ({
  style: {}, innerHTML: '', clientWidth: 800, clientHeight: 280,
  appendChild() {}, addEventListener() {}, removeEventListener() {},
  getBoundingClientRect: () => ({ left: 0, top: 0 }),
});
globalThis.document = { createElement: fakeEl, getElementById: () => null };
globalThis.window = { devicePixelRatio: 1 };
globalThis.requestAnimationFrame = () => {};
globalThis.ResizeObserver = class { observe() {} disconnect() {} };

const { vannaEmBounds, isZoomUsable, renderVannaDistChart } = await import('./options-charts.js');

let passed = 0, failed = 0;
function assert(label, cond, detail = '') {
  if (cond) { console.log(`  ✓ ${label}`); passed++; }
  else { console.error(`  ✗ ${label}${detail ? ' — ' + detail : ''}`); failed++; }
}

// 조회 탭과 같은 식(railway/dex-lookup.js)으로 행사가별 값을 만든다
function chain(spot, callOI, putOI, { step = spot * 0.025, iv = 0.5, dte = 30 } = {}) {
  const out = [];
  for (let k = spot * 0.7; k <= spot * 1.3 + 1e-9; k += step) {
    const K = +k.toFixed(2), m = K / spot;
    const c = Math.round(callOI(m)), p = Math.round(putOI(m));
    const g = calcGreeks(spot, K, dte, iv);
    const net = c - p;
    out.push({
      strike: K,
      dex:   (g.delta * c * 100 - g.delta * p * 100) / 1e6,
      gex:   net * g.gamma * 100 * spot / 1e6,
      vanna: g.vanna * net * 100 * spot / 1e6,
      avg_iv: null,
    });
  }
  return out;
}
const inView = (strikes, z) => strikes.filter(s => s.strike >= z.viewMin && s.strike <= z.viewMax).length;

const indexLike = chain(100, m => (m > 1 ? 1000 : 300), m => (m < 1 ? 1500 : 300));   // 지수형: 아래 풋, 위 콜
const callHeavy = chain(100, () => 2000, () => 500);                                    // 콜이 전 구간에 많음
const putHeavy  = chain(100, () => 400, () => 2000);                                    // 풋이 전 구간에 많음

console.log('vannaEmBounds');
for (const [name, ch] of [['지수형', indexLike], ['콜 많은 종목', callHeavy], ['풋 많은 종목', putHeavy]]) {
  const b = vannaEmBounds(ch, 100, 1);
  assert(`${name}: 하방 EM < 현재가 < 상방 EM`, b.emLower < 100 && b.emUpper > 100, JSON.stringify(b));
  assert(`${name}: 처음 범위에 행사가가 2개 이상`,
    inView(ch, { viewMin: b.initMin, viewMax: b.initMax }) >= 2, `${b.initMin}~${b.initMax}`);
}
const idx = vannaEmBounds(indexLike, 100, 1);
assert('지수형은 바나 경계를 그대로 씀', idx.emLower === idx.vannaFlipDown && idx.emUpper === idx.vannaFlipUp);
const ch = vannaEmBounds(callHeavy, 100, 1);
assert('콜 많은 종목은 바나 경계가 뒤집혀 있었음 (원인 재현)', ch.vannaFlipUp < 100 && ch.vannaFlipDown > 100,
  `up=${ch.vannaFlipUp} down=${ch.vannaFlipDown}`);

// 행사가 간격이 넓은 저가 종목: 범위가 좁아도 행사가가 들어와야 함
const lowPx = chain(8, () => 3000, () => 800, { step: 0.5 });
const lb = vannaEmBounds(lowPx, 8, 1);
assert('저가 종목도 처음 범위에 행사가 2개 이상', inView(lowPx, { viewMin: lb.initMin, viewMax: lb.initMax }) >= 2);

console.log('isZoomUsable');
const zSame = { dataMin: indexLike[0].strike, dataMax: indexLike.at(-1).strike, viewMin: 90, viewMax: 110 };
assert('같은 행사가 범위·현재가 포함이면 이어 씀', isZoomUsable(zSame, indexLike, 100));
const other = chain(250, () => 1200, () => 600);
assert('다른 종목(행사가 범위가 다름)이면 새로 잡음', !isZoomUsable(zSame, other, 250));
assert('뒤집힌 범위는 쓰지 않음', !isZoomUsable({ ...zSame, viewMin: 110, viewMax: 90 }, indexLike, 100));
assert('현재가가 범위 밖이면 쓰지 않음', !isZoomUsable({ ...zSame, viewMin: 120, viewMax: 130 }, indexLike, 100));
assert('같은 종목 다시 그리기면 현재가가 범위 밖이어도 이어 씀',
  isZoomUsable({ ...zSame, viewMin: 120, viewMax: 130 }, indexLike, 100, { sameSymbol: true }));
assert('같은 종목 다시 그리기면 크게 확대해 행사가가 1개만 보여도 이어 씀',
  isZoomUsable({ ...zSame, viewMin: 100.1, viewMax: 100.3 }, indexLike, 100.2, { sameSymbol: true }));
assert('같은 종목이어도 행사가 범위가 다르면 새로 잡음',
  !isZoomUsable(zSame, other, 250, { sameSymbol: true }));

console.log('renderVannaDistChart');
const el = fakeEl();
const a = renderVannaDistChart(el, callHeavy, 100, { mode: 'combined', dte: 1 });
assert('콜 많은 종목도 차트 범위에 행사가가 들어옴', a && inView(callHeavy, a._zoomRef) >= 2,
  a ? `${a._zoomRef.viewMin}~${a._zoomRef.viewMax}` : 'null');
const b = renderVannaDistChart(el, other, 250, { mode: 'combined', dte: 1, zoomState: a._zoomRef });
assert('이전 종목 줌을 넘겨도 새 종목 행사가가 보임', b && inView(other, b._zoomRef) >= 2,
  b ? `${b._zoomRef.viewMin}~${b._zoomRef.viewMax}` : 'null');
const c = renderVannaDistChart(el, callHeavy, 100.4, { mode: 'combined', dte: 1, zoomState: a._zoomRef });
assert('같은 종목 다시 그리면 줌을 이어 씀', c._zoomRef === a._zoomRef);
// 사용자가 현재가에서 먼 곳을 확대해 둔 뒤 현재가만 바뀌어 다시 그릴 때
const far = callHeavy.filter(s => s.strike > 112).map(s => s.strike);
a._zoomRef.setRange(far[0], far[0] + (a._zoomRef.dataMax - a._zoomRef.dataMin) * 0.2);
const keepMin = a._zoomRef.viewMin, keepMax = a._zoomRef.viewMax;
const d = renderVannaDistChart(el, callHeavy, 100.7, { mode: 'combined', dte: 1, zoomState: a._zoomRef, sameSymbol: true });
assert('현재가 밖을 확대해 둔 줌도 현재가 갱신 때 그대로', d._zoomRef === a._zoomRef
  && d._zoomRef.viewMin === keepMin && d._zoomRef.viewMax === keepMax, `${d._zoomRef.viewMin}~${d._zoomRef.viewMax}`);
const e = renderVannaDistChart(el, callHeavy, 100.7, { mode: 'combined', dte: 1, zoomState: a._zoomRef });
assert('종목을 바꿔 부를 때(sameSymbol 아님)는 화면 밖 줌을 새로 잡음 (18번 동작)', e._zoomRef !== a._zoomRef);

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
