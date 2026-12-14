// 테스트용 D1 흉내 — Node 내장 node:sqlite 사용 (설치 필요 없음, Node 22.5+)
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

export function makeD1(migrationPaths = []) {
  const db = new DatabaseSync(':memory:');
  for (const p of migrationPaths) db.exec(readFileSync(p, 'utf8'));
  const norm = r => (r ? { ...r } : r);
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a.map(v => (v === undefined ? null : v))),
    all: async () => ({ results: db.prepare(sql).all(...args).map(norm) }),
    first: async () => norm(db.prepare(sql).get(...args)) ?? null,
    run: async () => { const r = db.prepare(sql).run(...args); return { meta: { changes: Number(r.changes) } }; },
    _exec: () => db.prepare(sql).run(...args),
  });
  return {
    prepare: sql => stmt(sql),
    batch: async stmts => {
      db.exec('BEGIN');
      try { for (const s of stmts) s._exec(); db.exec('COMMIT'); }
      catch (e) { db.exec('ROLLBACK'); throw e; }
      return stmts.map(() => ({ success: true }));
    },
    _raw: db,
  };
}
