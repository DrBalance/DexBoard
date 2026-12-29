// ============================================
// level-dex.js — 벽(Call/Put Wall)·플립·히트맵용 지표 읽기
//   level_dex = 콜 델타 × (콜 OI − 풋 OI) × 100 / 1e6  (railway/vanna_analyzer.js calcLevelDex)
//   dex       = 실제 옵션 델타 합 (풋 델타 = N(d1) − 1)
// 현재가 위의 dex는 내가격 풋 때문에 음수가 되므로 벽·플립에는 level_dex를 쓴다.
// level_dex가 없는 예전 저장 데이터는 dex 자리에 같은 값이 들어 있어 그대로 대신 쓴다.
// ============================================
export function levelDex(s) {
  return s?.level_dex ?? s?.dex ?? 0;
}
