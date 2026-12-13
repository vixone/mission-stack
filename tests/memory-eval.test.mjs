import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {score, summarize, cases, fingerprint, parseHits, validReplay, resolveMx} from '../scripts/memory-eval.mjs';

test('no answers are different from failed searches',()=>{
  const q={expected:[]};
  for(const hits of [null,undefined,['wrong'],[null]]) assert.equal(score(q,hits).pass,false);
  assert.equal(score(q,[]).pass,true);
  for(const wire of [{},{contract_version:'memory-v1',command:'search',error:null,hits:[]},
    {contract_version:'memory-v2',outcome:'degraded',hits:[]},
    {contract_version:'memory-v2',outcome:'ok',hits:[]},
    {contract_version:'memory-v2',outcome:'unavailable',error:'index missing',hits:[]}]) {
    assert.throws(()=>parseHits(wire));
  }
  assert.deepEqual(parseHits({contract_version:'memory-v2',outcome:'empty',hits:[]}),[]);
  assert.deepEqual(parseHits({contract_version:'memory-v2',outcome:'ok',hits:[{id:'one'}]}),['one']);
});
test('rank, distractors, forbidden results and missing targets',()=>{
  const q={expected:['pty']};
  assert.equal(score({...q,first:true},['wrong','pty']).pass,false);
  assert.equal(score(q,['x','y','pty']).noise,2);
  assert.equal(score(q,['x','y','z','pty']).pass,false);
  assert.equal(score({...q,forbidden:['x']},['pty','x']).pass,false);
  assert.equal(score(q,[]).pass,false);
});
test('native replay binds its inputs and requires every recovery and briefing check',()=>{
  const ideal=cases.map(q=>q.expected);
  const native=summarize(cases, ideal, 'a');
  const checks={rebuild:true,repair:true,budget:true,retention:true};
  const report={native,checks,hash:'a'};
  assert.ok(validReplay(report));
  for(const key in checks) assert.ok(!validReplay({...report,checks:{...checks,[key]:false}}));
  assert.ok(!validReplay({...report,native:{...native,hash:'b'}}));
  assert.ok(!validReplay({...report,native:{...native,violations:1}}));
  assert.ok(!validReplay({...report,native:{...native,completed:false}}));
});
test('eval resolves configured mx before the installed binary and PATH',t=>{
  const home=mkdtempSync(join(tmpdir(),'memory-eval-test-'));
  t.after(()=>rmSync(home,{force:true,recursive:true}));
  const env={HOME:home,PATH:join(home,'path')};
  const installed=join(home,'.local','bin');
  for(const dir of [installed,env.PATH]) {
    mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,'mx'),'',{mode:0o700});
  }
  const configured=join(home,'configured mx');
  writeFileSync(configured,'',{mode:0o700});
  assert.equal(resolveMx({...env,MX_BIN:configured}),configured);
  assert.equal(resolveMx({...env,MX_BIN:'mx'}),join(env.PATH,'mx'));
  assert.equal(resolveMx(env),join(installed,'mx'));
  rmSync(join(installed,'mx'));
  assert.equal(resolveMx(env),join(env.PATH,'mx'));
});
test('held out controls reject incomplete and empty results',()=>{
  assert.ok(cases.some(q=>q.holdout&&q.expected.length));
  const ideal=cases.map(q=>q.expected);
  assert.equal(summarize(cases,ideal,'a').violations,0);
  assert.equal(summarize(cases,ideal.slice(1),'a').completed,false);
  assert.ok(summarize(cases,ideal.map(()=>[]),'a').violations>0);
  assert.notEqual(fingerprint([{a:1}]),fingerprint([{a:2}]));
});
