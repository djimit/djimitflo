import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Database from 'better-sqlite3';

function audit(claims, edges=[], origins=[]) {
  const db = new Database(':memory:');
  try {
    db.exec('CREATE TABLE swarm_claims(id,evidence_refs_json,created_from,status); CREATE TABLE swarm_evidence_edges(from_ref,to_ref,relation)');
    claims.forEach((refs,i)=>db.prepare('INSERT INTO swarm_claims VALUES(?,?,?,?)').run(i,JSON.stringify(refs),origins[i]??'same','supported'));
    for (const [from,to,relation='supports'] of edges) db.prepare('INSERT INTO swarm_evidence_edges VALUES(?,?,?)').run(from,to,relation);
    db.pragma('query_only=ON');
    return db.prepare(readFileSync(new URL('./commons-claim-overlap.sql',import.meta.url),'utf8')).get();
  } finally { db.close(); }
}

test('direct reuse across claims is distinct from repeated refs within a claim',()=>{
  const r=audit([[],['a','a'],['a','b'],['c']]);
  assert.equal(r.without_refs,1);
  assert.equal(r.duplicate_within,1);
  assert.equal(r.multi_source,1);
  assert.equal(r.supported_without_refs,1);
  assert.equal(r.sharing_across_origins,0);
  assert.equal(audit([['a'],['a']],[],['run1','run2']).sharing_across_origins,2);
  assert.equal(r.sharing_direct_ref,2);
  assert.equal(r.shared_upstream,0);
});

test('common supports ancestor counts once, infrastructure and unrelated evidence do not',()=>{
  const r=audit([['a','b'],['c','d'],['e','f']],[
    ['one','a'],['two','b'],['shared','one'],['shared','two'],['shared','two'],
    ['host','c','executes_with'],['host','d','executes_with'],['x','e'],['y','f'],
  ]);
  assert.equal(r.shared_upstream,1);
  assert.equal(r.with_support_edges,2);
});

test('cycles and depth truncation cannot be interpreted as clean evidence',()=>{
  assert.equal(audit([['a','b']],[['c','a'],['a','c']]).unresolved_depth,1);
  assert.equal(audit([['a',null]]),undefined);
  assert.equal(audit([{}]),undefined);
});
