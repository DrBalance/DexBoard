// node frontend/js/expiry-select.test.mjs
import assert from 'node:assert/strict';
import { commitSelection, isSelectionDirty, enabledExpiries, describeSelection } from './expiry-select.js';

let n = 0;
const t = (name, fn) => { fn(); n++; console.log('  ✓', name); };

const mk = () => ({
  '2026-12-18': { enabled: true,  weight: 1, dte: 1,  color: '#a' },
  '2026-12-21': { enabled: true,  weight: 1, dte: 4,  color: '#b' },
  '2027-02-19': { enabled: false, weight: 1, dte: 64, color: '#c' },
});

t('처음엔 바뀐 것이 없다', () => {
  assert.equal(isSelectionDirty(mk(), mk()), false);
  assert.equal(describeSelection(mk(), mk()), '만기 2개 합산 반영됨');
});

t('체크를 바꾸면 Apply 전까지 안내가 뜬다', () => {
  const d = mk(), a = mk();
  d['2026-12-18'].enabled = false;
  assert.equal(isSelectionDirty(d, a), true);
  assert.equal(describeSelection(d, a), '바꾼 선택은 Apply를 눌러야 반영돼요');
  assert.deepEqual(enabledExpiries(a), ['2026-12-18', '2026-12-21']);   // 아직 그대로
});

t('Apply하면 반영되고 색·DTE는 남는다', () => {
  const d = mk(), a = mk();
  d['2026-12-18'].enabled = false;
  d['2027-02-19'].enabled = true;
  d['2027-02-19'].weight = 2;
  commitSelection(d, a);
  assert.equal(isSelectionDirty(d, a), false);
  assert.deepEqual(enabledExpiries(a), ['2026-12-21', '2027-02-19']);
  assert.equal(a['2027-02-19'].weight, 2);
  assert.equal(a['2027-02-19'].color, '#c');
  assert.equal(describeSelection(d, a), '만기 2개 합산 반영됨 · 가중치 적용');
});

t('꺼진 만기의 가중치만 바꾼 것은 변경으로 보지 않는다', () => {
  const d = mk(), a = mk();
  d['2027-02-19'].weight = 3;
  assert.equal(isSelectionDirty(d, a), false);
});

t('모두 끄고 Apply하면 없다고 알려 준다', () => {
  const d = mk(), a = mk();
  Object.values(d).forEach(c => { c.enabled = false; });
  commitSelection(d, a);
  assert.deepEqual(enabledExpiries(a), []);
  assert.equal(describeSelection(d, a), '선택된 만기가 없어요');
});

t('draft에 없는 만기는 applied에서도 지운다', () => {
  const d = mk(), a = mk();
  delete d['2027-02-19'];
  commitSelection(d, a);
  assert.equal(a['2027-02-19'], undefined);
});

console.log(`\n${n} passed`);
