// gamma-section 라벨 배치 단위 테스트
// 실행: node frontend/js/gamma-section.test.mjs
import { pickNetLabels, stackLabels, toPriceUnits } from './gamma-section.js';

let passed = 0, failed = 0;
function assert(label, cond, detail = '') {
  if (cond) { console.log(`  ✓ ${label}`); passed++; }
  else { console.error(`  ✗ ${label}${detail ? ' — ' + detail : ''}`); failed++; }
}

console.log('\n[순감마 숫자 라벨] pickNetLabels');
{
  // 넓은 화면: 40px 간격이면 5글자(30px) 라벨이 다 들어감
  const wide = [0, 1, 2, 3].map(i => ({ x: 100 + i * 40, text: '+1.0B', side: 'up', abs: 100 + i }));
  assert('넓으면 전부 표시', pickNetLabels(wide).length === 4);
  // 좁은 화면: 10px 간격이면 겹침 → 큰 값부터 하나 건너 하나 정도만
  const narrow = [0, 1, 2, 3, 4, 5].map(i => ({ x: 100 + i * 10, text: '+1.0B', side: 'up', abs: [5, 9, 1, 7, 3, 8][i] }));
  const got = pickNetLabels(narrow);
  assert('좁으면 일부만', got.length < narrow.length && got.length >= 1, `${got.length}`);
  assert('가장 큰 값은 항상 표시', got.some(g => g.abs === 9));
  const xsorted = got.map(g => g.x).sort((a, b) => a - b);
  assert('표시한 라벨끼리 안 겹침', xsorted.every((v, i) => !i || v - xsorted[i - 1] >= 36), xsorted.join(','));
  // 위·아래는 서로 다른 줄이라 같은 x여도 둘 다 표시
  const both = [{ x: 100, text: '+1B', side: 'up', abs: 5 }, { x: 100, text: '−1B', side: 'down', abs: 4 }];
  assert('위·아래는 따로', pickNetLabels(both).length === 2);
  // 작은 값은 뺌
  assert('minAbs 미만 생략', pickNetLabels([{ x: 0, text: '+1M', side: 'up', abs: 1 }], { minAbs: 5 }).length === 0);
}

console.log('\n[세로선 라벨] stackLabels');
{
  const r = stackLabels([{ x: 100, text: 'G 7,252' }, { x: 120, text: '현재 7,302' }, { x: 400, text: '풋 6,998' }]);
  assert('가까운 두 라벨은 다른 줄', r[0] !== r[1], r.join(','));
  assert('먼 라벨은 첫 줄', r[2] === 0);
  assert('떨어져 있으면 모두 첫 줄', stackLabels([{ x: 0, text: 'a' }, { x: 100, text: 'b' }]).every(v => v === 0));
}

console.log('\n[단위 바꾸기] toPriceUnits');
{
  const m = { spot: 700, flip: 690, callWall: 710, putPeak: null, gex: 5, term: [{ flipAfter: 695 }], profile: [{ price: 700, gex: 1 }] };
  const v = toPriceUnits(m, 10);
  assert('가격만 ×10', v.spot === 7000 && v.flip === 6900 && v.callWall === 7100 && v.putPeak == null);
  assert('GEX는 그대로', v.gex === 5 && v.profile[0].gex === 1);
  assert('텀스트럭처 플립도 ×10', v.term[0].flipAfter === 6950);
  assert('비율 1이면 그대로', toPriceUnits(m, 1) === m);
}

console.log(`\n결과: ${passed} 통과, ${failed} 실패`);
if (failed) process.exit(1);
