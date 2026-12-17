/**
 * expiry-select.js — 만기 선택 패널의 상태 계산 (DOM 없음, 테스트용으로 분리)
 *
 * 패널에서 고치는 값(draft)과 화면에 반영된 값(applied)을 따로 둔다.
 *  - 체크·가중치를 바꾸면 draft만 바뀐다
 *  - Apply를 누르면 draft를 applied로 옮기고 다시 그린다
 *  - 현재가 갱신처럼 Apply 없이 다시 그릴 때는 applied만 쓴다
 */

// draft의 enabled·weight를 applied로 옮긴다 (색·DTE 등은 applied 것 유지)
export function commitSelection(draft, applied) {
  for (const [exp, d] of Object.entries(draft ?? {})) {
    if (!applied[exp]) applied[exp] = { ...d };
    else { applied[exp].enabled = d.enabled; applied[exp].weight = d.weight; }
  }
  for (const exp of Object.keys(applied)) if (!draft?.[exp]) delete applied[exp];
  return applied;
}

// 아직 Apply하지 않은 변경이 있는지
export function isSelectionDirty(draft, applied) {
  const keys = new Set([...Object.keys(draft ?? {}), ...Object.keys(applied ?? {})]);
  for (const k of keys) {
    const d = draft?.[k], a = applied?.[k];
    if (!d || !a) return true;
    if (!!d.enabled !== !!a.enabled) return true;
    if (d.enabled && Number(d.weight) !== Number(a.weight)) return true;
  }
  return false;
}

// 반영된 만기 (날짜순)
export function enabledExpiries(applied) {
  return Object.entries(applied ?? {})
    .filter(([, c]) => c?.enabled)
    .map(([e]) => e)
    .sort();
}

// 패널 위 한 줄 안내
export function describeSelection(draft, applied) {
  if (isSelectionDirty(draft, applied)) return '바꾼 선택은 Apply를 눌러야 반영돼요';
  const on = enabledExpiries(applied);
  if (!on.length) return '선택된 만기가 없어요';
  const weighted = on.some(e => Number(applied[e].weight) !== 1);
  return `만기 ${on.length}개 합산 반영됨${weighted ? ' · 가중치 적용' : ''}`;
}
