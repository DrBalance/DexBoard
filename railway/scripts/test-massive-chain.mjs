// Massive(옛 Polygon) 옵션체인 스냅샷 테스트 스크립트 (읽기 전용)
//
// 목적: Option Chain Snapshot 한 번의 호출에 DexBoard에 필요한 필드
//       (OI, IV, 그릭스, bid/ask, 거래량, 현재가)가 들어오는지 확인
//
// 주의: 무료 Options Basic 플랜에는 이 엔드포인트가 포함되지 않습니다.
//       Starter(15분 지연) 이상 키가 필요합니다. (403/NOT_AUTHORIZED 가 나오면 플랜 문제)
//
// 사용법:
//   MASSIVE_API_KEY=... node test-massive-chain.mjs [SYMBOL] [DAYS]
//   예) MASSIVE_API_KEY=... node test-massive-chain.mjs SPY 7
//
// 환경변수:
//   MASSIVE_API_KEY   필수 (채팅/코드/깃에 넣지 말 것)
//   MASSIVE_BASE      선택. 기본값 https://api.massive.com

const SYMBOL = (process.argv[2] || 'SPY').toUpperCase();
const DAYS = Math.max(0, Number(process.argv[3] ?? 7));
const API_KEY = process.env.MASSIVE_API_KEY;
const BASE = (process.env.MASSIVE_BASE || 'https://api.massive.com').replace(/\/$/, '');
const MAX_PAGES = 20; // 250개 x 20 = 최대 5,000 계약

if (!API_KEY) {
  console.error('MASSIVE_API_KEY 환경변수가 필요합니다.');
  process.exit(1);
}

// 미국 동부시간 기준 YYYY-MM-DD
function etDate(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86_400_000);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

// apiKey가 URL에 들어가므로 로그에는 절대 URL을 찍지 않는다
async function getJson(url, label) {
  const u = new URL(url);
  if (!u.searchParams.has('apiKey')) u.searchParams.set('apiKey', API_KEY);
  const t0 = Date.now();
  const res = await fetch(u, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(30_000) });
  const ms = Date.now() - t0;
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`${label} HTTP ${res.status} (${ms}ms): ${text.slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  console.log(`  ${label} OK (${ms}ms)`);
  return JSON.parse(text);
}

async function fetchPages(params, labelPrefix) {
  const results = [];
  let url = new URL(`${BASE}/v3/snapshot/options/${SYMBOL}`);
  url.searchParams.set('limit', '250');
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  for (let page = 0; page < MAX_PAGES; page++) {
    const j = await getJson(url, `${labelPrefix} p${page + 1}`);
    results.push(...(j.results ?? []));
    if (!j.next_url) break;
    url = new URL(j.next_url);
  }
  return results;
}

// 만기 범위 필터가 안 먹으면(400) 평일마다 만기를 하나씩 조회하는 방식으로 대체
async function fetchAll(gte, lte) {
  try {
    return await fetchPages({ 'expiration_date.gte': gte, 'expiration_date.lte': lte }, 'snapshot');
  } catch (e) {
    if (e.status !== 400) throw e;
    console.log('  범위 필터(expiration_date.gte/lte)가 거부되어 만기별 조회로 전환합니다.');
    const all = [];
    for (let i = 0; i <= DAYS; i++) {
      const d = etDate(i);
      const dow = new Date(`${d}T12:00:00Z`).getUTCDay();
      if (dow === 0 || dow === 6) continue;
      const part = await fetchPages({ expiration_date: d }, `snapshot ${d}`);
      all.push(...part);
    }
    return all;
  }
}

const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

async function main() {
  const gte = etDate(0);
  const lte = etDate(DAYS);
  console.log(`\n=== Massive 옵션체인 스냅샷 테스트: ${SYMBOL}, 만기 ${gte} ~ ${lte} ===`);
  console.log(`base: ${BASE}\n`);

  const raw = await fetchAll(gte, lte);

  const rows = raw.map((r) => ({
    option: r.details?.ticker ?? null,
    type: r.details?.contract_type ?? null,
    expiration: r.details?.expiration_date ?? null,
    strike: num(r.details?.strike_price),
    open_interest: num(r.open_interest),
    volume: num(r.day?.volume),
    iv: num(r.implied_volatility),
    delta: num(r.greeks?.delta),
    gamma: num(r.greeks?.gamma),
    bid: num(r.last_quote?.bid),
    ask: num(r.last_quote?.ask),
    quote_updated: r.last_quote?.last_updated ?? null,
    spot: num(r.underlying_asset?.price),
  }));

  const total = rows.length;
  const count = (fn) => rows.filter(fn).length;
  const pct = (n) => (total ? `${n} (${((n / total) * 100).toFixed(0)}%)` : '0');
  const spot = rows.find((r) => r.spot !== null)?.spot ?? null;
  const expirations = [...new Set(rows.map((r) => r.expiration))].sort();

  // 같은 만기·행사가의 콜/풋 IV 불일치(ITM IV 이상값 점검)
  const byKey = new Map();
  for (const r of rows) {
    if (!(r.iv > 0)) continue;
    const k = `${r.expiration}|${r.strike}`;
    const e = byKey.get(k) ?? {};
    e[r.type] = r.iv;
    byKey.set(k, e);
  }
  let pairs = 0;
  let mismatched = 0;
  for (const e of byKey.values()) {
    if (e.call && e.put) {
      pairs++;
      const avg = (e.call + e.put) / 2;
      if (Math.abs(e.call - e.put) / avg > 0.3) mismatched++;
    }
  }

  console.log('\n--- 요약 ---');
  console.log(`계약 수:                  ${total}`);
  console.log(`기초자산 현재가:           ${spot ?? '없음'}`);
  console.log(`OI > 0 인 계약:            ${pct(count((r) => (r.open_interest ?? 0) > 0))}`);
  console.log(`IV > 0 인 계약:            ${pct(count((r) => (r.iv ?? 0) > 0))}`);
  console.log(`gamma > 0 인 계약:         ${pct(count((r) => (r.gamma ?? 0) > 0))}`);
  console.log(`bid > 0 인 계약:           ${pct(count((r) => (r.bid ?? 0) > 0))}`);
  console.log(`volume 필드가 있는 계약:   ${pct(count((r) => r.volume !== null))}`);
  console.log(`volume > 0 인 계약:        ${pct(count((r) => (r.volume ?? 0) > 0))}`);
  console.log(`콜/풋 IV 짝 ${pairs}개 중 30% 이상 차이: ${mismatched}개`);
  console.log(`만기 목록:                 ${expirations.join(', ') || '없음'}`);
  const qt = rows.find((r) => r.quote_updated)?.quote_updated;
  console.log(`시세 갱신 시각(샘플):      ${qt ?? '없음'} (나노초 타임스탬프일 수 있음)`);

  // 현재가 근처 샘플 (가장 가까운 만기, OI>0 우선)
  const firstExp = expirations[0];
  const near = rows
    .filter((r) => r.expiration === firstExp && (r.open_interest ?? 0) > 0)
    .sort((a, b) => Math.abs(a.strike - (spot ?? a.strike)) - Math.abs(b.strike - (spot ?? b.strike)))
    .slice(0, 6);
  console.log(`\n--- 샘플 (만기 ${firstExp}, 현재가 근처, OI>0) ---`);
  if (near.length) console.table(near.map(({ spot: _s, quote_updated: _q, ...r }) => r));
  else console.log('샘플로 쓸 계약이 없습니다. 위 요약을 확인하세요.');

  console.log('\n판정 가이드:');
  console.log('- OI>0, IV>0, gamma>0, volume 이 모두 높으면 DexBoard 계산에 바로 쓸 수 있음');
  console.log('- "콜/풋 IV 차이"가 많으면 Alpaca처럼 OTM IV로 보정 필요');
  console.log('- 장 마감 후에는 bid/IV가 비어 있을 수 있으니 장중(미국 동부 9:30~16:00)에도 실행');
}

main().catch((e) => {
  console.error('\n실패:', e.message);
  if (e.status === 403 || /NOT_AUTHORIZED|not authorized/i.test(e.message)) {
    console.error('=> 현재 플랜에 Option Chain Snapshot이 포함되지 않았을 수 있습니다 (무료 Basic 제외).');
  }
  process.exit(1);
});
