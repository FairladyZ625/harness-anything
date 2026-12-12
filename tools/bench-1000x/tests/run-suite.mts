#!/usr/bin/env node
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { dataset, seed } from './seed-10m-ledger.mts';
import { chaos, verifyOracles } from './verify-invariants-oracle.mts';
import { runPhysicalLimits } from './storage-physical-limits.mts';

export function parse(argv:string[]){const values=new Map<string,string>();for(let index=0;index<argv.length;index++){const word=argv[index]!;if(!word.startsWith('--'))throw Error(`unexpected argument ${word}`);const key=word.slice(2),value=argv[++index];if(!value||value.startsWith('--'))throw Error(`missing value for --${key}`);values.set(key,value)}const tier=values.get('tier')??'smoke',scale=Number(values.get('scale')??(tier==='smoke'?'0.01':'1'));assert(['smoke','scale','full'].includes(tier));assert([0.01,0.1,1].includes(scale));return {tier,scale,out:resolve(values.get('out')??join(tmpdir(),'bench-1000x-report.json'))}}

export async function run(options=parse(process.argv.slice(2))){
  const root=mkdtempSync(join(tmpdir(),'ha-bench-1000x-')),runRoot=join(root,'run'),startedAt=new Date().toISOString(),data=dataset(options.scale);
  mkdirSync(runRoot,{recursive:true});
  Object.assign(process.env,{
    HARNESS_DAEMON_USER_ROOT:join(root,'daemon'),
    HARNESS_DAEMON_ID:'bench-1000x',
    ...(process.env.HARNESS_MANAGED_POSTGRES_CACHE_DIR?{}:{HARNESS_MANAGED_POSTGRES_CACHE_DIR:join(tmpdir(),'ha-bench-1000x-postgres-cache')}),
    ...(process.env.HARNESS_KEYCLOAK_RUNTIME_CACHE_DIR?{}:{HARNESS_KEYCLOAK_RUNTIME_CACHE_DIR:join(root,'keycloak-cache')}),
  });
  const reports:Record<string,unknown>={};
  try{
    const fixtureRoot=join(root,'seed');mkdirSync(fixtureRoot,{recursive:true});
    const git=spawnSync('git',['init','-q'],{cwd:fixtureRoot,encoding:'utf8'});assert.equal(git.status,0,git.stderr);
    console.log('[bench-1000x] Arm 0: bounded streaming seed');
    reports.seed=await seed(fixtureRoot,data);
    console.log('[bench-1000x] Arm 1: upgrade snapshot crash and exact-byte recovery');
    reports.chaos=await chaos(fixtureRoot);
    console.log('[bench-1000x] Arm 1: write-skew, PG parity/RLS, rollback suites');
    reports.oracle=await verifyOracles({tier:options.tier});
    console.log('[bench-1000x] Arm 3: WAL and outbox physical probes');
    reports.storage=await runPhysicalLimits();
    if(options.tier!=='smoke')reports.daemon=await (await import('./daemon-scale-soak.mts')).runDaemonScale(join(root,'center'),options.scale);
    if(options.tier==='full')reports.client=await (await import('./client-bounds.mts')).runClientBounds({rootDir:process.cwd(),runRoot});
    const profile=await (await import('./benchmark-profile.mts')).collectProfile(fixtureRoot,data,startedAt,'20261212',{tier:options.tier});
    const report={...profile,arms:{arm0:reports.seed,arm1:reports.chaos,arm1Oracles:reports.oracle,arm2:reports.daemon??{status:'deferred-to-scale-tier'},arm3:reports.storage,arm4:reports.client??{status:'deferred-to-full-tier'}}};
    mkdirSync(dirname(options.out),{recursive:true});writeFileSync(options.out,JSON.stringify(report,null,2)+'\n');
    console.log(`[bench-1000x] report: ${options.out}`);
    return report;
  }finally{rmSync(root,{recursive:true,force:true})}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){try{console.log(JSON.stringify(await run(),null,2))}catch(error){console.error(error);process.exitCode=1}}
