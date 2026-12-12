import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { activateEmptyCanonicalGeneration, openSqliteEventStore, createPreUpgradeLedgerSnapshot, restorePreUpgradeLedgerSnapshot, verifyPreUpgradeLedgerSnapshot, verifyPostUpgradeLedgerContinuity } from '@harness-anything/storage';
import { resolvePostgresBinaryCacheRoot } from '../../../packages/storage/test/postgres/pg-cluster-template.fixture.ts';
import { append, dataset, repoId } from './seed-10m-ledger.mts';

const sha=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
const require=createRequire(import.meta.url);
export function hasLocalManagedPostgresCache(env:NodeJS.ProcessEnv=process.env){
  if(env.DATABASE_URL?.trim())return true;
  return existsSync(join(resolvePostgresBinaryCacheRoot(env),'rbac','runtime','postgres','.installed'));
}
const measureFile=(file:string,pattern?:string,timeout=600_000)=>{
  const args=['--experimental-strip-types','--test',...(pattern?['--test-name-pattern',pattern]:[]),file];
  const result=spawnSync(process.execPath,args,{cwd:process.cwd(),encoding:'utf8',windowsHide:true,timeout});
  if(result.status!==0)throw new Error(`${file}: exit=${result.status} signal=${result.signal}\n${result.stdout}\n${result.stderr}`);
  return {exitCode:result.status,output:(result.stdout+result.stderr).split(/\r?\n/).filter(line=>/^(?:✔|✖|# tests|# pass|# fail|# duration|ok |not ok)/.test(line))};
};

export async function chaos(rootInput:string){
  mkdirSync(join(rootInput,'harness','drafts'),{recursive:true});
  mkdirSync(join(rootInput,'.worktrees','bench-wip'),{recursive:true});
  const draft=join(rootInput,'harness','drafts','unsynced.md'),wip=join(rootInput,'.worktrees','bench-wip','note.txt');
  writeFileSync(draft,'unsynced document bytes\0\xff');writeFileSync(wip,'uncommitted worktree bytes\0\xfe');
  const shape={...dataset(.01),events:10050};
  const initial=openSqliteEventStore({rootInput,repoId,generation:3});let expectedRevision:number;
  try{expectedRevision=initial.revision()}finally{initial.close()}
  if(expectedRevision===0){activateEmptyCanonicalGeneration({rootInput,repoId});await append(rootInput,shape,shape.events);expectedRevision=shape.events}
  const store=openSqliteEventStore({rootInput,repoId,generation:3});
  let bytes:string[];
  try{const database=new (await import('node:sqlite')).DatabaseSync(join(rootInput,'.harness','store','generations','3','ledger.sqlite'),{readOnly:true});try{bytes=(database.prepare('SELECT event_json FROM event ORDER BY revision').all() as {event_json:string}[]).map(row=>Buffer.from(row.event_json).toString('hex'))}finally{database.close()}}
  finally{store.close()}
  const state=join(rootInput,'.harness','bench-chaos.json');
  const before={draft:sha(readFileSync(draft)),wip:sha(readFileSync(wip)),bytes};writeFileSync(state,JSON.stringify(before));
  const source=`import { createRequire } from 'node:module'; const require=createRequire(import.meta.url); const { createPreUpgradeLedgerSnapshot }=require(process.env.BENCH_STORAGE); await createPreUpgradeLedgerSnapshot({rootInput:process.env.BENCH_ROOT,repoId:'${repoId}',snapshotDir:process.env.BENCH_SNAPSHOT,targetCommit:'chaos-interrupted',onStageBeforePublish(){process.kill(process.pid,'SIGKILL')}});`;
  const child=spawnSync(process.execPath,['--experimental-strip-types','--input-type=module','--eval',source],{cwd:process.cwd(),env:{...process.env,BENCH_ROOT:rootInput,BENCH_STATE:state,BENCH_STORAGE:require.resolve('@harness-anything/storage'),BENCH_SNAPSHOT:join(rootInput,'.harness','upgrade-snapshots','interrupted')},encoding:'utf8',timeout:60_000,windowsHide:true});
  assert.notEqual(child.status,0,'simulated power loss must terminate the snapshot publisher');
  const interruptedSnapshot=join(rootInput,'.harness','upgrade-snapshots','interrupted');
  assert.equal(existsSync(interruptedSnapshot),false,'incomplete snapshot must not be published');
  const snapshot=join(rootInput,'.harness','upgrade-snapshots','recovered');
  const manifest=await createPreUpgradeLedgerSnapshot({rootInput,repoId,snapshotDir:snapshot,targetCommit:'rollback-to-original'});
  assert.equal(verifyPreUpgradeLedgerSnapshot(snapshot).ledgerCut.headDigest,manifest.ledgerCut.headDigest);
  assert.equal(manifest.ledgerCut.revision,expectedRevision);
  await restorePreUpgradeLedgerSnapshot({snapshotDir:snapshot,rootInput});
  const continuity=verifyPostUpgradeLedgerContinuity({rootInput,repoId,preUpgradeCut:manifest.ledgerCut});assert.equal(continuity.ok,true,JSON.stringify(continuity));
  assert.equal(sha(readFileSync(draft)),JSON.parse(readFileSync(state,'utf8')).draft);
  assert.equal(sha(readFileSync(wip)),JSON.parse(readFileSync(state,'utf8')).wip);
  const restored=openSqliteEventStore({rootInput,repoId,generation:3});
  try{
    assert.equal(restored.revision(),bytes.length);
    const database=new (await import('node:sqlite')).DatabaseSync(join(rootInput,'.harness','store','generations','3','ledger.sqlite'),{readOnly:true});try{const after=(database.prepare('SELECT event_json FROM event ORDER BY revision').all() as {event_json:string}[]).map(row=>Buffer.from(row.event_json).toString('hex'));assert.deepEqual(after,bytes,'canonical event_json bytes changed')}finally{database.close()}
  }finally{restored.close()}
  return {manifestSchema:manifest.schema,events:bytes.length,canonicalEventBytesVerified:bytes.length,unsyncedDraftBytesVerified:readFileSync(draft).length,worktreeDraftBytesVerified:readFileSync(wip).length,interruptedChildExit:child.status,unpublishedSnapshotNotVisible:true,continuity};
}

export async function verifyOracles(options:{tier?:string}={}){
  const tier=options.tier??'smoke';
  const cycle=measureFile('packages/storage/test/postgres/pg-write-point-exists-cycle-skew.test.ts',undefined,120_000);
  assert(cycle.output.some(line=>line.startsWith('✔')),cycle.output.join('\n'));
  const algebraicParity=measureFile('packages/storage/test/projection/algebraic-delta-shadow-parity.test.ts',undefined,120_000);
  assert(algebraicParity.output.some(line=>line.startsWith('✔')),algebraicParity.output.join('\n'));
  let pgParity:unknown;
  if(tier!=='smoke'||hasLocalManagedPostgresCache()){
    const result=measureFile('packages/storage/test/postgres/pg-algebraic-shadow-parity.integration.test.ts',undefined,tier==='smoke'?180_000:600_000);
    assert(result.output.some(line=>line.startsWith('✔')),result.output.join('\n'));
    pgParity=result;
  }else{
    pgParity={status:'skipped',reason:'no local managed PostgreSQL binary cache or DATABASE_URL in smoke tier; algebraic shadow parity verified via algebraic-delta-shadow-parity.test.ts'};
  }
  const rollback=measureFile('packages/daemon/test/edge-upgrade-dst-faults.test.ts','20261209',120_000);
  assert(rollback.output.some(line=>line.startsWith('✔')),rollback.output.join('\n'));
  return {cycleBarrier:cycle,algebraicShadowParity:algebraicParity,projectionDigestAndForceRls:pgParity,upgradeKillRollback:rollback};
}
