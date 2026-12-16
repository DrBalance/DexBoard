#!/usr/bin/env node
// Marketdata.app 옵션체인 테스트 (읽기 전용)
// 사용: MARKETDATA_TOKEN=... node test-marketdata-chain.mjs [SYMBOL] [DAYS]
//   FULL=1 을 붙이면 첫 만기 1개를 strikeLimit 없이 전체 조회해 크레딧을 측정합니다.
// 토큰은 Authorization 헤더로만 전송하며 어디에도 출력하지 않습니다.

const TOKEN = process.env.MARKETDATA_TOKEN;
const BASE = process.env.MARKETDATA_BASE || 'https://api.marketdata.app';
const SYMBOL = (process.argv[2] || 'SPY').toUpperCase();
const DAYS = Number(process.argv[3] || 7);
const FULL = process.env.FULL === '1';

if (!TOKEN) {
  console.error('환경변수 MARKETDATA_TOKEN 이 필요합니다.\n  export MARKETDATA_TOKEN="발급받은토큰"');
  process.exit(1);
}

let lastRemaining = null;

async function call(path, params = {}) {
  const qs = new URLSearchParams(params).toString();
  const url = `${BASE}${path}${qs ? '?' + qs : ''}`;
  const t0 = Date.now();
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/json' },
  });
  const ms = Date.now() - t0;
  const h = (k) => res.headers.get(k);
  const remaining = h('x-api-ratelimit-remaining');
  const consumed = h('x-api-ratelimit-consumed');
  const limit = h('x-api-ratelimit-limit');
  let body = null;
  try { body = await res.json(); } catch { /* ignore */ }
  const delta = lastRemaining != null && remaining != null ? lastRemaining - Number(remaining) : null;
  if (remaining != null) lastRemaining = Number(remaining);
  return { status: res.status, ms, body, consumed, remaining, limit, delta };
}

function rows(b) {
  // 컬럼 배열 → 행 배열
  if (!b || b.s !== 'ok' || !Array.isArray(b.optionSymbol)) return [];
  const n = b.optionSymbol.length;
  const out = [];
  for (let i = 0; i < n; i++) {
    const g = (k) => (Array.isArray(b[k]) ? b[k][i] : null);
    out.push({
      sym: b.optionSymbol[i], exp: g('expiration'), side: g('side'), strike: g('strike'),
      bid: g('bid'), ask: g('ask'), volume: g('volume'), oi: g('openInterest'),
      spot: g('underlyingPrice'), iv: g('iv'), delta: g('delta'), gamma: g('gamma'),
      updated: g('updated'),
    });
  }
  return out;
}

function pct(a, f) { return a.length ? ((a.filter(f).length / a.length) * 100).toFixed(0) + '%' : '-'; }

function report(label, r) {
  const rs = rows(r.body);
  console.log(`\n── ${label}`);
  console.log(`   HTTP ${r.status} | ${r.ms}ms | 이번 호출 consumed=${r.consumed ?? '?'} | 잔여=${r.remaining ?? '?'}/${r.limit ?? '?'} | 잔여 변화=${r.delta ?? '?'}`);
  if (r.status !== 200 && r.status !== 203) {
    console.log('   본문:', JSON.stringify(r.body)?.slice(0, 300));
    return rs;
  }
  if (!rs.length) { console.log('   데이터 없음:', JSON.stringify(r.body)?.slice(0, 200)); return rs; }
  console.log(`   계약 ${rs.length}개 | OI>0 ${pct(rs, x => x.oi > 0)} | IV>0 ${pct(rs, x => x.iv > 0)} | gamma>0 ${pct(rs, x => x.gamma > 0)} | bid>0 ${pct(rs, x => x.bid > 0)} | volume>0 ${pct(rs, x => x.volume > 0)}`);
  console.log(`   spot=${rs[0].spot} | updated 샘플=${rs[0].updated != null ? new Date(rs[0].updated * 1000).toISOString() : '-'}`);
  return rs;
}

function ivMismatch(rs) {
  const m = new Map();
  for (const x of rs) {
    const k = `${x.exp}|${x.strike}`;
    const e = m.get(k) || {};
    e[x.side] = x;
    m.set(k, e);
  }
  let pairs = 0, bad = 0;
  for (const e of m.values()) {
    if (e.call?.iv > 0 && e.put?.iv > 0) {
      pairs++;
      const a = e.call.iv, b = e.put.iv;
      if (Math.abs(a - b) / Math.max(a, b) > 0.3) bad++;
    }
  }
  return { pairs, bad };
}

function sample(rs) {
  const spot = rs[0]?.spot;
  const near = [...rs].sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot)).slice(0, 8)
    .sort((a, b) => a.strike - b.strike || String(a.side).localeCompare(b.side));
  console.log('   strike  side  iv      delta   gamma    OI      vol   bid    ask');
  for (const x of near) {
    console.log('   ' + [
      String(x.strike).padEnd(7), String(x.side).padEnd(5),
      String(x.iv != null ? x.iv.toFixed(3) : '-').padEnd(7),
      String(x.delta != null ? x.delta.toFixed(3) : '-').padEnd(7),
      String(x.gamma != null ? x.gamma.toFixed(5) : '-').padEnd(8),
      String(x.oi ?? '-').padEnd(7), String(x.volume ?? '-').padEnd(5),
      String(x.bid ?? '-').padEnd(6), String(x.ask ?? '-'),
    ].join(' '));
  }
}

(async () => {
  console.log(`Marketdata 테스트: ${SYMBOL}, 앞으로 ${DAYS}일 이내 만기`);

  // 1) 만기 목록
  const ex = await call(`/v1/options/expirations/${SYMBOL}/`);
  console.log(`\n── 만기 목록: HTTP ${ex.status} | consumed=${ex.consumed ?? '?'} | 잔여=${ex.remaining ?? '?'}/${ex.limit ?? '?'}`);
  if (ex.status !== 200 && ex.status !== 203) { console.log('   본문:', JSON.stringify(ex.body)?.slice(0, 300)); process.exit(1); }
  const today = new Date().toISOString().slice(0, 10);
  const limitDate = new Date(Date.now() + DAYS * 864e5).toISOString().slice(0, 10);
  const exps = (ex.body.expirations || []).filter(d => d >= today && d <= limitDate).slice(0, 5);
  console.log(`   대상 만기: ${exps.join(', ') || '(없음)'}`);
  if (!exps.length) process.exit(0);

  // 2) 단일 만기, strikeLimit=10, 실시간(기본) 모드
  const a = await call(`/v1/options/chain/${SYMBOL}/`, { expiration: exps[0], strikeLimit: '10' });
  const ra = report(`A) ${exps[0]} 1개 만기, 행사가 10개, 기본 모드`, a);
  if (ra.length) { sample(ra); const iv = ivMismatch(ra); console.log(`   콜/풋 IV 30%+ 불일치: ${iv.bad}/${iv.pairs} 쌍`); }

  // 3) 같은 요청 cached 모드
  const b = await call(`/v1/options/chain/${SYMBOL}/`, { expiration: exps[0], strikeLimit: '10', mode: 'cached' });
  report(`B) 같은 요청, mode=cached`, b);

  // 4) 여러 만기 합산
  let all = [];
  const before = lastRemaining;
  for (const d of exps) {
    const r = await call(`/v1/options/chain/${SYMBOL}/`, { expiration: d, strikeLimit: '20' });
    const rs = rows(r.body);
    console.log(`   ${d}: HTTP ${r.status}, 계약 ${rs.length}개, 잔여 변화=${r.delta ?? '?'}`);
    all = all.concat(rs);
  }
  console.log(`\n── C) 만기 ${exps.length}개 × 행사가 20개 합산: 계약 ${all.length}개, 총 크레딧 사용 ≈ ${before != null && lastRemaining != null ? before - lastRemaining : '?'}`);
  if (all.length) {
    console.log(`   OI>0 ${pct(all, x => x.oi > 0)} | IV>0 ${pct(all, x => x.iv > 0)} | gamma>0 ${pct(all, x => x.gamma > 0)} | volume>0 ${pct(all, x => x.volume > 0)}`);
    const iv = ivMismatch(all);
    console.log(`   콜/풋 IV 30%+ 불일치: ${iv.bad}/${iv.pairs} 쌍`);
  }

  // 5) 선택: 첫 만기 전체
  if (FULL) {
    const f = await call(`/v1/options/chain/${SYMBOL}/`, { expiration: exps[0] });
    report(`D) ${exps[0]} 전체 행사가, 기본 모드 (FULL=1)`, f);
    const fc = await call(`/v1/options/chain/${SYMBOL}/`, { expiration: exps[0], mode: 'cached' });
    report(`E) ${exps[0]} 전체 행사가, mode=cached (FULL=1)`, fc);
    const fa = await call(`/v1/options/chain/${SYMBOL}/`, { expiration: 'all', mode: 'cached' });
    report(`F) 전체 만기 전체 행사가, mode=cached (FULL=1)`, fa);
  } else {
    console.log('\n(첫 만기 전체 행사가 크레딧을 재려면 FULL=1 을 붙여 다시 실행하세요.)');
  }
})().catch(e => { console.error('실패:', e.message); process.exit(1); });
