import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { hostname, networkInterfaces, totalmem } from 'node:os';
import { statfs } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { pgRuntimeFixture } from '../../../packages/storage/test/postgres/pg-runtime.fixture.ts';
import { hasLocalManagedPostgresCache } from './verify-invariants-oracle.mts';

export function measureOsFileDescriptorCount():number{
  try{
    if(process.platform==='win32'){
      const out=execFileSync('powershell',['-NoProfile','-Command',`(Get-Process -Id ${process.pid}).HandleCount`],{encoding:'utf8',windowsHide:true,timeout:5_000}).trim();
      const count=Number.parseInt(out,10);
      if(Number.isFinite(count)&&count>0)return count;
    }else{
      const count=readdirSync('/dev/fd').length;
      if(Number.isFinite(count)&&count>0)return count;
    }
  }catch{
    return process.getActiveResourcesInfo().length;
  }
  return process.getActiveResourcesInfo().length;
}

export interface PercentileSummary{p50:number;p95:number;p99:number}
export interface ProfileMetrics{
  rejectionRate:number;
  latencyMs:PercentileSummary;
  eventLoopDelayMs:PercentileSummary;
  walBytes:number;
  fileDescriptorCount:number;
  outboxBacklog:PercentileSummary;
}

const git=(...args:string[])=>execFileSync('git',args,{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();
export async function collectProfile(root:string,dataset:Record<string,unknown>,startedAt:string,seed:string,options:{tier?:string;metrics:ProfileMetrics}){
  const tier=options.tier??'smoke';
  const {metrics}=options;
  for(const value of [metrics.rejectionRate,metrics.latencyMs.p50,metrics.latencyMs.p95,metrics.latencyMs.p99,metrics.eventLoopDelayMs.p50,metrics.eventLoopDelayMs.p95,metrics.eventLoopDelayMs.p99,metrics.walBytes,metrics.fileDescriptorCount,metrics.outboxBacklog.p50,metrics.outboxBacklog.p95,metrics.outboxBacklog.p99]){
    assert(Number.isFinite(value),`non-finite profile metric: ${value}`);
  }
  const filesystem=await statfs(root),interfaces=networkInterfaces();
  const database=new DatabaseSync(':memory:');let sqliteVersion:string;
  try{sqliteVersion=String((database.prepare('select sqlite_version() version').get() as {version:string}).version)}finally{database.close()}
  let postgresVersion='unavailable (no local managed PostgreSQL cache in smoke tier)',synchronousCommit='unavailable',wal='unavailable';
  if(tier!=='smoke'||hasLocalManagedPostgresCache()){
    const postgres=await pgRuntimeFixture();
    try{const data=await postgres.pool.query("SELECT version(), current_setting('synchronous_commit') AS synchronous_commit, current_setting('wal_level') AS wal_level, current_setting('wal_buffers') AS wal_buffers");postgresVersion=String(data.rows[0].version);synchronousCommit=String(data.rows[0].synchronous_commit);wal=JSON.stringify({level:data.rows[0].wal_level,buffers:data.rows[0].wal_buffers})}finally{await postgres.pool.end();await postgres.close()}
  }
  const result={schema:'bench-1000x/profile/v1',gitCommitSha:git('rev-parse','HEAD'),os:{platform:process.platform,release:(await import('node:os')).release(),arch:process.arch,cpuCount:(await import('node:os')).cpus().length,totalMemoryBytes:totalmem()},filesystem:{blockSize:filesystem.bsize,blocks:filesystem.blocks,device:filesystem.type},nodeVersion:process.version,postgresVersion,sqliteVersion,synchronousCommit,wal,dataset,seed,cacheState:{cold:'process-local synthetic fresh paths',warm:'same fixture repeated requests'},durationMs:Date.now()-Date.parse(startedAt),rejectionRate:metrics.rejectionRate,latencyMs:metrics.latencyMs,eventLoopDelayMs:metrics.eventLoopDelayMs,walBytes:metrics.walBytes,fileDescriptorCount:metrics.fileDescriptorCount,outboxBacklog:metrics.outboxBacklog,peakRssBytes:process.resourceUsage().maxRSS*1024,host:hostname(),interfaceCount:Object.keys(interfaces).length,runSeedDigest:createHash('sha256').update(seed).digest('hex')};
  return result;
}
