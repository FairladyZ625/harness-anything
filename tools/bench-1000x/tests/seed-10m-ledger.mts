import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { activateEmptyCanonicalGeneration, openSqliteEventStore } from '@harness-anything/storage';
import { REPLAY_TASK_GRAPH } from '@harness-anything/kernel/internal/domain/task-graph.ts';
import { compileEntityPinEvent } from '@harness-anything/kernel/internal/domain/entity-pin-event.ts';
import { compileRelationCreatedEvent } from '@harness-anything/kernel/internal/domain/relation-event.ts';
import { deriveRelationId } from '@harness-anything/kernel/internal/domain/entity-relation.ts';
import { canonicalLedgerCut } from '@harness-anything/kernel/internal/ports/canonical-event-store.ts';
import { docBundle } from '../../../packages/storage/test/store/task-event-store.fixtures.ts';

export const repoId = 'bench-1000x';
const actor = {principal:{personId:'person_bench'},executor:null};
const taskId = (index:number) => `task_${String(index).padStart(26,'0')}`;
const hash = (text:string) => createHash('sha256').update(text).digest('hex');

export function dataset(scale:number) {
  assert([0.01,0.1,1].includes(scale));
  return {scale,events:10_000_000*scale,tasks:Math.max(5001,50_000*scale),edges:Math.max(5000,300_000*scale),hub:5000,hot:10000,blobBytes:50*1024**2};
}

function eventAt(revision:number, shape:ReturnType<typeof dataset>) {
  const base={actor,source:'local' as const,workspaceRevision:revision,eventId:`event-bench-${revision}`,opId:`op-bench-${revision}`,occurredAt:new Date(Date.UTC(2026,0,1)+revision*1000).toISOString()};
  if(revision<=shape.tasks+1){
    const id=taskId(revision-2);
    return {...base,schema:'task-event/v1',type:'task_created',taskId:id,payload:{task:{schema:'task/v2',taskId:id,title:`Benchmark ${revision}`,taskClass:'standard',status:'planned',graph:REPLAY_TASK_GRAPH,currentNode:'implementation',iteration:0,createdBy:actor,completionGateIds:[],presetSnapshotDigest:null,pinned:false}}};
  }
  const index=revision-shape.tasks-2;
  if(index<shape.edges){
    const source=index<shape.hub?0:1+Math.floor((index-shape.hub)/(shape.tasks-10)), target=index<shape.hub?index+1:source+1+(index-shape.hub)%(shape.tasks-10);
    const identity={source:`task/${taskId(source)}`,target:`task/${taskId(target)}`,type:'depends-on',direction:'directed' as const};
    return compileRelationCreatedEvent({...base,record:{...identity,relation_id:deriveRelationId(identity),origin:'declared',rationale:'benchmark',state:'active',targetObservedVersion:1}});
  }
  const offset=index-shape.edges, cold=offset-shape.hot;
  return compileEntityPinEvent({...base,entityRef:`task/${taskId(cold<0?0:1+cold%(shape.tasks-1))}`,pinned:(cold<0?offset:Math.floor(cold/(shape.tasks-1)))%2===0}).event;
}

function appendInitialBlob(rootInput:string, blobBytes:number){
  const store=openSqliteEventStore({rootInput,repoId,generation:3});
  try {
    if(store.revision()>0)return;
    const fence={repoId,holder:'benchmark',epoch:(store.writerFence()?.epoch??0)+1};
    store.claimWriter(fence);
    const opId='op-bench-1';
    const bundle=docBundle({currentCut:()=>canonicalLedgerCut(repoId,null)},'x'.repeat(blobBytes),1,opId,'context/benchmark.md');
    const result=store.appendCommand({fence,intent:{opId,intentDigest:hash(opId),summary:'benchmark'},events:[bundle.event],blobs:bundle.blobs});
    assert.equal(result.status,'accepted_durable',JSON.stringify(result).slice(0,300));
  } finally {store.close()}
}

export async function append(rootInput:string, shape:ReturnType<typeof dataset>, end:number){
  const batchLatenciesMs:number[]=[];
  let attemptedOps=0,rejectedOps=0;
  if(end>0){
    const blobStart=performance.now();
    appendInitialBlob(rootInput,shape.blobBytes);
    batchLatenciesMs.push(performance.now()-blobStart);
    attemptedOps+=1;
  }
  await setImmediate();
  const store=openSqliteEventStore({rootInput,repoId,generation:3});
  try {
    const fence={repoId,holder:'benchmark',epoch:(store.writerFence()?.epoch??0)+1};
    store.claimWriter(fence);
    for(let cursor=store.revision();cursor<end;){
      const size=Math.min(128,end-cursor),opId=`op-bench-${cursor+size}`;
      const events=Array.from({length:size},(_,index)=>eventAt(cursor+index+1,shape));
      const start=performance.now();
      const result=store.appendCommand({fence,intent:{opId,intentDigest:hash(opId),summary:'benchmark'},events,blobs:[]});
      batchLatenciesMs.push(performance.now()-start);
      attemptedOps+=1;
      if(result.status!=='accepted_durable')rejectedOps+=1;
      assert.equal(result.status,'accepted_durable',JSON.stringify(result).slice(0,300));
      cursor+=events.length;
      await setImmediate();
    }
    assert.equal(store.revision(),end);
    return {batchLatenciesMs,attemptedOps,rejectedOps};
  } finally {store.close()}
}

export async function seed(rootInput:string,shape:ReturnType<typeof dataset>){
  mkdirSync(join(rootInput,'harness'),{recursive:true});
  activateEmptyCanonicalGeneration({rootInput,repoId});
  const stats=await append(rootInput,shape,shape.events);
  const peakMiB=process.resourceUsage().maxRSS/1024;
  assert(peakMiB<512,`peak RSS ${peakMiB} MiB`);
  return {peakMiB,attemptedOps:stats.attemptedOps,rejectedOps:stats.rejectedOps,batchLatenciesMs:stats.batchLatenciesMs};
}
