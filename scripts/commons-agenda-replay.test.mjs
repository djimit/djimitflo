import test from 'node:test';
import assert from 'node:assert/strict';
import { simulate, classify } from './commons-agenda-replay.mjs';

test('one question per round, first hit stops scanning and leaves the queue', () => {
  const rows = Array(24).fill('pair');
  for (const rotate of [true,false]) {
    const run = simulate(rows,rotate,3);
    assert.deepEqual(run,{visited:3,lookups:3,questions:3,withTest:3});
  }
  assert.equal(rows.length,24);
});

test('ten misses block newest-first, rotation advances across failed scans', () => {
  const rows = [...Array(10).fill('miss'),'source','pair'];
  assert.deepEqual(simulate(rows,false,3),{visited:10,lookups:30,questions:0,withTest:0});
  assert.deepEqual(simulate(rows,true,3),{visited:12,lookups:12,questions:2,withTest:1});
  assert.equal(simulate([],true,3).questions,0);
  assert.equal(simulate(['miss'],true,3).lookups,3);
});

test('test names alone do not count as direct references', () => {
  const files = ['packages/server/src/services/example.ts'];
  const tests = new Map([['packages/server/src/__tests__/example.test.ts','export {}']]);
  assert.equal(classify([],tests),'miss');
  assert.equal(classify(files,tests),'source');
  tests.set([...tests.keys()][0],"import {foo} from '../services/example'");
  assert.equal(classify(files,tests),'pair');
  assert.equal(classify(['packages/server/src/services/example.test.ts'],tests),'source');
});

test('one pass spends at most one lookup per record on a fixed snapshot', () => {
  for (let size=0;size<=64;size++) {
    const rows = Array.from({length:size},(_,i) => i%3===0?'pair':'miss');
    const run = simulate(rows,true,size,true);
    assert.equal(run.questions,Math.ceil(size/3));
    assert.equal(run.visited,size);
    assert.equal(run.lookups,size);
  }
});

test('snapshot omits discussed and refined proposals, preserves signal source and newest order', async () => {
  const {default: Database} = await import('better-sqlite3');
  const {readFileSync} = await import('node:fs');
  const db = new Database(':memory:');
  try {
    db.exec(`CREATE TABLE self_improvements(id,status,refined_at,title,description,evidence_refs_json,created_at);
      CREATE TABLE agent_messages(payload_json);
      CREATE TABLE judgments(judgment,subject_id,mode,answers_json,created_at);
      INSERT INTO self_improvements VALUES
        ('a','needs_grounding',NULL,'one','first','[]',1),
        ('b','needs_grounding',NULL,'two','second','["signal:12345678"]',2),
        ('c','needs_grounding',NULL,'three','third','[]',3),
        ('d','needs_grounding',4,'four','last','[]',4);
      INSERT INTO agent_messages VALUES('{"action":"social.question","params":{"topic_ref":"proposal:c"}}');
      INSERT INTO judgments VALUES ('commons_signal','12345678','on','{"source":"trace"}',1);`);
    const sql = readFileSync(new URL('./commons-agenda-snapshot.sql',import.meta.url),'utf8');
    db.pragma('query_only = ON');
    assert.deepEqual(db.prepare(sql).all(),[{text:'two second',seed:'trace'},{text:'one first',seed:null}]);
  } finally { db.close(); }
});

test('bad rows and oversized batches abort rather than returning a partial report', async () => {
  const {measure} = await import('./commons-agenda-replay.mjs');
  for (const rows of [[{text:'',seed:null}],Array(65).fill(null),[{text:'abc',seed:'../x'}]]) {
    assert.throws(()=>measure(rows,new Map(),'.'));
  }
});

test('stronger evidence needs a matching export, import and call inside a test', async () => {
  const { hasTestCall } = await import('./commons-agenda-replay.mjs');
  const source = 'export function parseReceipt() {}';
  const check = (body, text='parseReceipt', src=source) => hasTestCall(text,'packages/server/src/receipt.ts',src,
    'packages/server/src/__tests__/receipt.test.ts', "import {it} from 'vitest'; import { parseReceipt as parse } from '../receipt'; "+body);
  assert.equal(check("it('x',()=>parse())"),true);
  assert.equal(check("it('x',()=>parse())",'parseReceiptLater'),false);
  assert.equal(check("it('x',()=>parse())",'parseReceipt','// export function parseReceipt() {}'),false);
  assert.equal(check("it('x',()=>{const parse=()=>true; parse()})"),false);
  assert.equal(check("parse(); it('x',()=>true)"),false);
  assert.equal(check("it('x',()=>{ /* parse() */ })"),false);
  assert.equal(check("it('x',()=>{ function unused(){parse()} })"),false);
});
