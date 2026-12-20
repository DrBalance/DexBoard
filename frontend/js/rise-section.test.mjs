import assert from 'node:assert/strict';
import { parseCsv, latestCandidates, ruleStats } from './rise-section.js';

const csv = `week,date,symbol,rule,dir,close,week_move_sigma,gex_norm,flip,call_wall,ret1w,ex1w,ret4w,ex4w
2026-11-06,2026-11-06,AAA,N,long,10,1.5,-0.3,11,12,2,1,5,4
2026-11-06,2026-11-06,BBB,R4,long,20,0.4,0.2,19,22,-1,-2,,
2026-11-06,2026-11-06,CCC,R3,short,30,0.2,-0.4,31,35,1,1,1,1
2026-11-13,2026-11-13,DDD,N,long,40,1.2,-0.2,42,45,3,2,,
2026-12-18,2026-12-18,EEE,N,long,50,1.1,-0.5,55,60,,,,
2026-12-18,2026-12-18,FFF,N,long,60,2.4,-0.3,65,70,,,,
2026-12-18,2026-12-18,GGG,R1S,short,70,1.3,0.3,60,72,,,,
`;
let n = 0; const t = (name, f) => { f(); n++; };
const rows = parseCsv(csv);

t('parse', () => {
  assert.equal(rows.length, 7);
  assert.equal(rows[0].close, 10);
  assert.equal(rows[1].ex4w, null);
  assert.equal(rows[0].rule, 'N');
});
t('latest week long only, sorted by sigma', () => {
  const c = latestCandidates(rows);
  assert.equal(c.week, '2026-12-18');
  assert.deepEqual(c.list.map(r => r.symbol), ['FFF', 'EEE']);
  assert.equal(c.prevGap, true);
});
t('no gap when weekly', () => {
  const c = latestCandidates(rows.filter(r => r.week <= '2026-11-13'));
  assert.equal(c.week, '2026-11-13');
  assert.equal(c.prevGap, false);
  assert.deepEqual(c.list.map(r => r.symbol), ['DDD']);
});
t('stats', () => {
  const s = ruleStats(rows);
  assert.equal(s.N[1].n, 2); assert.equal(s.N[1].avg, 1.5); assert.equal(s.N[1].hit, 1);
  assert.equal(s.N[1].weeks, 2); assert.equal(s.N[1].weeksUp, 2);
  assert.equal(s.N[4].n, 1);
  assert.equal(s.R4[1].n, 1); assert.equal(s.R4[1].hit, 0);
  assert.equal(s.R4[4].n, 0); assert.equal(s.R4[4].avg, null);
});
t('empty', () => {
  assert.deepEqual(parseCsv(''), []);
  assert.equal(latestCandidates([]).week, null);
});
console.log(`rise-section: ${n} pass`);
