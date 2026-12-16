// Alpaca 옵션체인 테스트 스크립트 (읽기 전용, 주문/계좌 변경 없음)
//
// 목적: Alpaca 무료(indicative) 피드로 DexBoard에 필요한 필드
//       (OI, IV, 감마/델타, bid/ask)가 실제로 들어오는지 확인
//
// 사용법:
//   ALPACA_KEY_ID=... ALPACA_SECRET=... node railway/scripts/test-alpaca-chain.mjs [SYMBOL] [DAYS]
//   예) node railway/scripts/test-alpaca-chain.mjs SPY 7
//
// 환경변수:
//   ALPACA_KEY_ID, ALPACA_SECRET   필수 (키는 채팅/코드/깃에 넣지 말 것)
//   ALPACA_TRADING_BASE            선택. 기본값 https://paper-api.alpaca.markets
//                                   (라이브 키면 https://api.alpaca.markets)
//   ALPACA_FEED                    선택. 기본값 indicative (OPRA 유료 구독 시 opra)

const SYMBOL = (process.argv[2] || 'SPY').toUpperCase();
const DAYS = Math.max(0, Number(process.argv[3] ?? 7));
const KEY_ID = process.env.ALPACA_KEY_ID;
const SECRET = process.env.ALPACA_SECRET;
const TRADING_BASE = (process.env.ALPACA_TRADING_BASE || 'https://paper-api.alpaca.markets').replace(/\/$/, '');
const DATA_BASE = 'https://data.alpaca.markets';
const FEED = process.env.ALPACA_FEED || 'indicative';
const MAX_PAGES = 5;

if (!KEY_ID || !SECRET) {
  console.error('ALPACA_KEY_ID / ALPACA_SECRET 환경변수가 필요합니다.');
  process.exit(1);
}

const HEADERS = {
  'APCA-API-KEY-ID': KEY_ID,
  'APCA-API-SECRET-KEY': SECRET,
  accept: 'application/json',
};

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

async function getJson(url, label) {
  const t0 = Date.now();
  const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(20_000) });
  const ms = Date.now() - t0;
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${label} HTTP ${res.status} (${ms}ms): ${text.slice(0, 300)}`);
  }
  console.log(`  ${label} OK (${ms}ms)`);
  return JSON.parse(text);
}

// 1) 계약 목록 + OI  (Trading API)
async function fetchContracts(gte, lte) {
  const out = [];
  let token;
  for (let page = 0; page < MAX_PAGES; page++) {
    const u = new URL(`${TRADING_BASE}/v2/options/contracts`);
    u.searchParams.set('underlying_symbols', SYMBOL);
    u.searchParams.set('expiration_date_gte', gte);
    u.searchParams.set('expiration_date_lte', lte);
    u.searchParams.set('limit', '1000');
    if (token) u.searchParams.set('page_token', token);
    const j = await getJson(u, `contracts p${page + 1}`);
    out.push(...(j.option_contracts ?? []));
    token = j.next_page_token;
    if (!token) break;
  }
  return out;
}

// 2) 스냅샷: 시세 + IV + 그릭스  (Market Data API)
async function fetchSnapshots(gte, lte) {
  const snaps = {};
  let token;
  for (let page = 0; page < MAX_PAGES; page++) {
    const u = new URL(`${DATA_BASE}/v1beta1/options/snapshots/${SYMBOL}`);
    u.searchParams.set('feed', FEED);
    u.searchParams.set('limit', '1000');
    u.searchParams.set('expiration_date_gte', gte);
    u.searchParams.set('expiration_date_lte', lte);
    if (token) u.searchParams.set('page_token', token);
    const j = await getJson(u, `snapshots p${page + 1}`);
    Object.assign(snaps, j.snapshots ?? {});
    token = j.next_page_token;
    if (!token) break;
  }
  return snaps;
}

const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

async function main() {
  const gte = etDate(0);
  const lte = etDate(DAYS);
  console.log(`\n=== Alpaca 옵션체인 테스트: ${SYMBOL}, 만기 ${gte} ~ ${lte}, feed=${FEED} ===`);
  console.log(`trading base: ${TRADING_BASE}\n`);

  const contracts = await fetchContracts(gte, lte);
  const snaps = await fetchSnapshots(gte, lte);

  // OCC 심볼로 조인
  const rows = contracts.map((c) => {
    const s = snaps[c.symbol] ?? {};
    const g = s.greeks ?? {};
    const q = s.latestQuote ?? {};
    return {
      option: c.symbol,
      type: c.type,
      expiration: c.expiration_date,
      strike: num(c.strike_price),
      open_interest: num(c.open_interest),
      oi_date: c.open_interest_date ?? null,
      iv: num(s.impliedVolatility),
      delta: num(g.delta),
      gamma: num(g.gamma),
      bid: num(q.bp),
      ask: num(q.ap),
      hasSnapshot: Boolean(snaps[c.symbol]),
    };
  });

  const count = (fn) => rows.filter(fn).length;
  const total = rows.length;
  const pct = (n) => (total ? `${n} (${((n / total) * 100).toFixed(0)}%)` : '0');
  const expirations = [...new Set(rows.map((r) => r.expiration))].sort();

  console.log('\n--- 요약 ---');
  console.log(`계약 수(contracts):        ${total}`);
  console.log(`스냅샷 수(snapshots):      ${Object.keys(snaps).length}`);
  console.log(`스냅샷과 조인된 계약:      ${pct(count((r) => r.hasSnapshot))}`);
  console.log(`OI 값이 있는 계약:         ${pct(count((r) => r.open_interest !== null))}`);
  console.log(`OI > 0 인 계약:            ${pct(count((r) => (r.open_interest ?? 0) > 0))}`);
  console.log(`IV > 0 인 계약:            ${pct(count((r) => (r.iv ?? 0) > 0))}`);
  console.log(`gamma > 0 인 계약:         ${pct(count((r) => (r.gamma ?? 0) > 0))}`);
  console.log(`bid > 0 인 계약:           ${pct(count((r) => (r.bid ?? 0) > 0))}`);
  console.log(`OI 기준일(샘플):           ${rows.find((r) => r.oi_date)?.oi_date ?? '없음'}`);
  console.log(`만기 목록:                 ${expirations.join(', ') || '없음'}`);

  // 가운데 행사가 근처 샘플 (OI>0 우선)
  const withOi = rows.filter((r) => (r.open_interest ?? 0) > 0 && r.iv !== null);
  const strikes = withOi.map((r) => r.strike).sort((a, b) => a - b);
  const mid = strikes[Math.floor(strikes.length / 2)];
  const sample = [...withOi]
    .sort((a, b) => Math.abs(a.strike - mid) - Math.abs(b.strike - mid))
    .slice(0, 6);

  console.log('\n--- 샘플 (중간 행사가 근처, OI>0) ---');
  if (sample.length) console.table(sample.map(({ hasSnapshot, ...r }) => r));
  else console.log('OI>0 이면서 IV가 있는 계약이 없습니다. 위 요약을 확인하세요.');

  console.log('\n판정 가이드:');
  console.log('- "OI > 0" 비율이 높고 "IV/gamma > 0" 도 높으면 DexBoard 계산에 쓸 수 있음');
  console.log('- OI가 거의 0/없음이면 이 소스는 GEX에 부적합');
  console.log('- 장 마감 후에는 bid/ask·IV가 비어 있을 수 있으니 장중(미국 동부 9:30~16:00)에도 한 번 실행');
}

main().catch((e) => {
  console.error('\n실패:', e.message);
  process.exit(1);
});
