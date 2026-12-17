// heatmap 단위 테스트 — 실행: node frontend/js/heatmap.test.mjs
// VIX 방향이 바뀌면 그려 둔 히트맵(조회 탭 포함)을 다시 칠하는지 본다
const els = {};
globalThis.document = { getElementById: id => els[id] ?? null };
globalThis.requestAnimationFrame = () => {};
const { renderHeatmap, setHeatmapVix } = await import('./heatmap.js');

let passed = 0, failed = 0;
function assert(label, cond, detail = '') {
  if (cond) { console.log(`  ✓ ${label}`); passed++; }
  else { console.error(`  ✗ ${label}${detail ? ' — ' + detail : ''}`); failed++; }
}

// 바나가 DEX보다 큰 만기 (DEX 우세가 아니어야 VIX 부호를 씀)
const strikes = [95, 100, 105].map(k => ({ strike: k, dex: 0.01, gex: 0, vanna: k === 105 ? 5 : -3, charm: k === 105 ? 2 : -1 }));
const t0 = Date.UTC(2026, 11, 17, 15, 0);
const vix = (a, b) => [{ ts: new Date(t0).toISOString(), v: a }, { ts: new Date(t0 + 6 * 60000).toISOString(), v: b }];

console.log('heatmap');
els.lk = { innerHTML: '' };
setHeatmapVix(vix(16, 15));                 // VIX 하락
renderHeatmap('lk', strikes, 100);
const down = els.lk.innerHTML;
assert('처음 그림', down.length > 0);

setHeatmapVix(vix(15, 15.5));               // VIX 상승으로 바뀜 → 다시 칠함
const up = els.lk.innerHTML;
const greens = h => (h.match(/rgba\(34,197,94/g) ?? []).length;
assert('VIX 방향이 바뀌면 다시 칠함', up !== down);
assert('녹색·빨강 칸 수가 맞바뀜', greens(up) !== greens(down), `down=${greens(down)} up=${greens(up)}`);

els.lk.innerHTML = 'X';
setHeatmapVix(vix(15.5, 16));               // 같은 상승 방향 → 그대로
assert('같은 방향이면 다시 그리지 않음', els.lk.innerHTML === 'X');

delete els.lk;
setHeatmapVix(vix(16, 15));                 // 화면에서 사라진 히트맵은 건너뜀 (오류 없음)
assert('사라진 히트맵은 건너뜀', true);

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
