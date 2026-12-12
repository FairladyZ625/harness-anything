import assert from 'node:assert/strict';
import { openSqliteEventStore } from '@harness-anything/storage';
import { createCenterFixture } from '../../scale/center-fixture.mjs';
import { connectReplicas, measureCenter, runFaultScenario } from '../../scale/center-campaign.mjs';
import { defaultTrafficModel } from '../../scale/center-bench.mjs';

export async function runDaemonScale(rootDir:string,scale:number){
  const nodes=1000,fixture=await createCenterFixture({nodes,scale});
  try{
    const baseline=await measureCenter(fixture,async()=>undefined);
    const backup=await connectReplicas(fixture,nodes,{fresh:true,timeoutMs:600_000});
    try{
      assert.equal(backup.report.recovered,nodes,JSON.stringify(backup.report.errors.slice(0,3)));
      const claimFence=await fixture.request('position');
      assert(Number.isSafeInteger(claimFence.epoch));
      return {nodes,replicas:backup.report.recovered,basebackupMs:backup.report.recoveryMs,position:claimFence.position,metrics:baseline,slowConsumer:await runFaultScenario('slow-read',{fixture,model:defaultTrafficModel(),nodes:64,durationMs:1000})};
    }finally{await Promise.all(backup.clients.map(client=>client.close()))}
  }finally{await fixture.close()}
}

export function inspectLedger(rootDir:string){const store=openSqliteEventStore({rootInput:rootDir,repoId:'center-bench',readOnly:true});try{return {revision:store.revision(),cut:store.currentCut()}}finally{store.close()}}
