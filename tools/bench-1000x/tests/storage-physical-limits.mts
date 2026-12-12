import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { activateEmptyCanonicalGeneration, openSqliteEventStore } from '@harness-anything/storage';
import { initRepo } from '../../../packages/storage/test/store/task-event-store.fixtures.ts';
import { repoId } from './seed-10m-ledger.mts';

export async function runPhysicalLimits(){
  const scratch=mkdtempSync(join(tmpdir(),'ha-bench-physical-')),root=join(scratch,'repo');
  try{
    mkdirSync(root,{recursive:true});
    initRepo(root);
    activateEmptyCanonicalGeneration({rootInput:root,repoId});
    const store=openSqliteEventStore({rootInput:root,repoId,generation:3});
    try{
      const database=new DatabaseSync(join(root,'.harness','store','generations','3','ledger.sqlite'));
      let walP99Ms=0,walBytes=0;
      const latency:number[]=[];
      try{for(let index=0;index<100;index++){const start=performance.now();database.exec('BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS bench_wal(n INTEGER); INSERT INTO bench_wal VALUES (1); COMMIT;');latency.push(performance.now()-start);walBytes=Math.max(walBytes,statSync(`${join(root,'.harness','store','generations','3','ledger.sqlite')}-wal`).size)}latency.sort((a,b)=>a-b);walP99Ms=latency[Math.floor(latency.length*.99)]!;database.exec('PRAGMA wal_checkpoint(TRUNCATE)')}finally{database.close()}
      const raw=new DatabaseSync(join(root,'.harness','store','generations','3','ledger.sqlite'),{readOnly:true});let outbox:unknown;try{outbox=raw.prepare('SELECT pending_revision,published_revision FROM git_outbox WHERE singleton=1').get()}finally{raw.close()}
      assert(store.revision()===0);
      return {eventCount:store.revision(),walP99Ms,walBytes,outbox,database:process.versions.sqlite};
    }finally{store.close()}
  }finally{rmSync(scratch,{recursive:true,force:true})}
}
