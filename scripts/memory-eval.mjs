// Native keyword retrieval and index recovery checks.
// Every replay uses a disposable store.
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {accessSync, constants, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter, isAbsolute, join, resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';

const fixture = name => JSON.parse(readFileSync(new URL(`../tests/fixtures/memory/${name}.json`,import.meta.url)));
export const cases=fixture('cases');
const corpus=fixture('corpus');
const findingId=id=>`mission-eval-${id}`;
const sha=data=>createHash('sha256').update(data).digest('hex');
export const fingerprint=value=>sha(JSON.stringify(value));

export function score({expected,first,forbidden=[]},ids){
  if(!Array.isArray(ids)||ids.some(id=>typeof id!=='string'||!id)) return {pass:false,failed:true,noise:0};
  const noise=ids.length-new Set(ids.filter(id=>expected.includes(id))).size;
  const pass=!ids.some(id=>forbidden.includes(id)) && (expected.length===0 ? ids.length===0 :
    expected.every(id=>ids.slice(0,first?1:3).includes(id)));
  return {pass,noise,precision:ids.length?(ids.length-noise)/ids.length:null};
}
export function summarize(queries,results,hash){
  const scores=queries.map((q,i)=>({id:q.id,...score(q,results[i])}));
  const correct=scores.filter(s=>s.pass).length;
  return {hash,completed:results.length===queries.length&&scores.length>0&&!scores.some(s=>s.failed),
    correct,violations:scores.length-correct,noise:scores.reduce((n,s)=>n+s.noise,0),scores};
}
export function parseHits(wire){
  if(wire?.error==null&&wire?.contract_version==='memory-v2'&&['ok','empty'].includes(wire.outcome)&&
     Array.isArray(wire.hits)&&(wire.outcome==='empty')===(wire.hits.length===0)) return wire.hits.map(h=>h?.id);
  throw Error('Search failed or returned an incomplete memory-v2 contract');
}
function seed(path){
  const db=new DatabaseSync(path);
  try {
    db.exec(readFileSync(new URL('../mx/src/schema.sql',import.meta.url),'utf8'));
    db.exec(readFileSync(new URL('../mx/src/knowledge.sql',import.meta.url),'utf8'));
    db.exec("INSERT INTO meta VALUES('schema_version','2')");
    const at='2026-01-01T00:00:00Z';
    for(const [key,text] of corpus.lessons) db.prepare('INSERT INTO memories VALUES(?,?,?,?)').run(key,text,at,at);
    for(const [id,title,body,parent] of corpus.issues) db.prepare(`INSERT INTO issues(id,title,description,issue_type,parent_id,status,created_at,updated_at)
      VALUES(?,?,?,?,?,'closed',?,?)`).run(id,title,body,parent?'task':'epic',parent??null,at,at);
    const add=db.prepare(`INSERT INTO issues(id,title,description,issue_type,status,created_at,updated_at,closed_at,close_reason)
      VALUES(?,?,?,'finding','closed',?,?,?,'Verified against test fixture')`);
    for(const [id,claim] of corpus.lessons) add.run(findingId(id),'[finding] Fixture evidence '+id,claim,at,at,at);
  } finally {db.close()}
}
function required(key){
  if(!isAbsolute(process.env[key]??'')) throw Error(`Set ${key} to an absolute path`);
  return process.env[key];
}
export function resolveMx(env){
  const configured=env.MX_BIN;
  if(configured?.includes('/')) return resolve(configured);
  const candidates=(env.PATH??'/usr/bin:/bin').split(delimiter).map(dir=>resolve(dir,configured||'mx'));
  if(!configured&&env.HOME) candidates.unshift(join(env.HOME,'.local','bin','mx'));
  for(const path of candidates){
    try {
      accessSync(path,constants.X_OK);
      if(statSync(path).isFile()) return path;
    } catch { /* try next path */ }
  }
  throw Error('Cannot find mx; set MX_BIN to an executable');
}
function run(bin,args,env,input){
  return execFileSync(bin,args,{env,input,encoding:'utf8',timeout:180000,maxBuffer:32*1024*1024,stdio:['pipe','pipe','pipe']});
}
function measure(queries,query){
  const latency=[];
  const hits=queries.map(q=>{
    const start=performance.now();
    const ids=parseHits(JSON.parse(query(q)));
    latency.push({id:q.id,mode:q.mode,ms:Math.round(performance.now()-start)});
    return ids;
  });
  return {hits,latency};
}
const fixtureChecks=['budget','retention','rebuild','repair'];
export function validReplay({hash,native,checks}) {
  return Boolean(hash&&hash===native.hash&&native.completed&&native.violations===0&&
    fixtureChecks.every(key=>checks?.[key]===true));
}

function reviewFixtures(mx,env){
  const cli=(args,input)=>run(mx,args,env,input);
  const associate=(project,id)=>cli(['knowledge','associate','--project',project,'--mission',id]);
  associate('alpha','mission-ambl');
  for(const [id,claim,scope,status='established'] of corpus.lessons){
    const finding=findingId(id);
    const project=scope==='transferable'?undefined:scope;
    if(project) associate(project,finding);
    const record={id,claim,scope:project?'project':scope,project,kind:'lesson',
      status:status==='proposed'?status:'established',authority:status==='proposed'?'inferred':'verified',
      rationale:'Covered by the isolated regression fixture.',applies_when:'Testing this scenario.',
      sources:[{id:'lesson:'+id,hash:sha(claim)},{id:'issue:'+finding,hash:sha(claim)}],
      expected_revision:0,idempotency_key:'eval-'+id,verified_at:'2025-01-01T00:00:00Z'};
    if(id==='orchid-install') record.relationships=[{type:'supersedes',target:'obsolete-install'}];
    cli(['knowledge','apply','--json'],JSON.stringify(record));
  }
  const old=JSON.parse(cli(['knowledge','get','--id','obsolete-install','--json']));
  const {revision, ...request}=old.record??old;
  const allowed=['id','claim','rationale','applies_when','sources','authority','scope','project','kind','verified_at'];
  cli(['knowledge','apply','--approve-lifecycle','--json'],JSON.stringify({
    ...Object.fromEntries(allowed.map(k=>[k,request[k]])),expected_revision:revision??1,status:'superseded',idempotency_key:'eval-superseded'}));
}

function verifiedAt(wire,source){
  const {status}=wire;
  return wire.contract_version==='memory-v2'&&wire.outcome==='ok'&&wire.error==null&&
    status?.verified===true&&status.pending===0&&status.source===source&&status.checked===source;
}

async function replayNative(report,root){
  const mx=resolveMx(process.env);
  const env={PATH:process.env.PATH,HOME:root,MX_DB:join(root,'source.db')};
  if(process.env.MEMORY_MODEL_DIR!==undefined) env.MEMORY_MODEL_DIR=process.env.MEMORY_MODEL_DIR;
  seed(env.MX_DB);
  reviewFixtures(mx,env);
  const {generation:source}=JSON.parse(run(mx,['knowledge','export','--json'],env));
  if(!/^[a-f0-9]{64}$/.test(source)) throw Error('Missing fixture export generation');
  const memory=args=>JSON.parse(run(mx,['memory',...args,'--json'],env));
  const status=()=>memory(['status','--verify']);
  const checks={};
  const rebuilt=memory(['rebuild']); // Native rebuild is always lexical.
  const initial=status();
  const index=new DatabaseSync(join(`${realpathSync(env.MX_DB)}.memory-rust-v1`,'index.db'));
  let damaged;
  try {
    damaged=index.prepare("UPDATE item SET body='wrong' WHERE section='records'").run().changes>0;
  } finally {index.close()}
  let rejected=false;
  try {status()} catch(error) {
    if(!Number.isInteger(error.status)||error.status===0) throw error;
    const wire=JSON.parse(error.stdout);
    rejected=wire.contract_version==='memory-v2'&&wire.outcome==='degraded'&&typeof wire.error==='string';
  }
  const repaired=memory(['reconcile','--no-model']);
  checks.repair=damaged&&rejected&&[initial,repaired,status()].every(wire=>verifiedAt(wire,source));
  const rebuiltAgain=memory(['rebuild']);
  const final=status();
  checks.rebuild=[rebuilt,initial,rebuiltAgain,final].every(wire=>verifiedAt(wire,source))&&
    ['vectors','lesson_vectors'].every(kind=>{
      const coverage=final.status[kind];
      return coverage?.state==='unavailable'&&coverage.present===0&&Number.isSafeInteger(coverage.pending)&&coverage.pending>=0;
    });
  const {planBriefing,BRIEF_TYPE}=await import('../adapters/pi/extensions/mission-stack/context-coordinator.ts');
  const receipts=[];
  const result=measure(cases,q=>{
    const wire=memory(['lookup','--mode',q.mode,'--project',q.project,'--query',q.query,'--no-model']);
    if(q.mode==='brief') {
      const body=planBriefing(wire.hits,[],Buffer.byteLength,8);
      const again=planBriefing(wire.hits,[{role:'custom',customType:BRIEF_TYPE,content:body}],Buffer.byteLength,8);
      receipts.push({id:q.id,tokensUpperBound:Buffer.byteLength(body),repeated:Boolean(again),required:q.expected.length>0});
    }
    return JSON.stringify(wire);
  });
  report.native={...summarize(cases,result.hits,report.hash),...result};
  checks.budget=receipts.some(r=>r.required)&&receipts.every(r=>r.tokensUpperBound<=500&&(!r.required||r.tokensUpperBound>0));
  checks.retention=receipts.every(r=>!r.repeated);
  report.binaries.mx=sha(readFileSync(mx));
  Object.assign(report,{checks,receipts,source,queries:fingerprint(cases),scope:fingerprint(cases.map(q=>q.project)),
    config:fingerprint({modes:['no-model'],briefLimit:500,runner:sha(readFileSync(new URL(import.meta.url)))}),
    expected:cases.map(({id,expected,forbidden=[]})=>({id,expected,forbidden}))});
  report.passed=validReplay(report);
  return report;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  if(process.argv.length===2){
    execFileSync(process.execPath,['--test','tests/memory-eval.test.mjs'],{stdio:'inherit'});
  } else {
    if(process.argv.length!==3||process.argv[2]!=='--native') throw Error('Expected --native');
    const root=mkdtempSync(join(tmpdir(),'memory-eval-'));
    try {
      const report=await replayNative({hash:fingerprint({corpus,cases}),binaries:{}},root);
      if(report.passed===false) process.exitCode=1;
      const json=JSON.stringify(report,null,2)+'\n';
      if(process.env.MEMORY_EVAL_RECEIPT) writeFileSync(required('MEMORY_EVAL_RECEIPT'),json,{mode:0o600,flag:'wx'});
      process.stdout.write(json);
    } catch (error) {
      console.error(error.status!=null?`Fixture subprocess failed (${error.status}): ${String(error.stderr).slice(-300)}`:error.message);
      process.exitCode=1;
    } finally {rmSync(root,{recursive:true,force:true})}
  }
}
