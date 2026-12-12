import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { hostname, networkInterfaces, totalmem } from 'node:os';
import { statfs } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { pgRuntimeFixture } from '../../../packages/storage/test/postgres/pg-runtime.fixture.ts';
import { hasLocalManagedPostgresCache } from './verify-invariants-oracle.mts';

const git=(...args:string[])=>execFileSync('git',args,{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();
export async function collectProfile(root:string,dataset:Record<string,unknown>,startedAt:string,seed:string,options:{tier?:string}={}){
  const tier=options.tier??'smoke';
  const filesystem=await statfs(root),interfaces=networkInterfaces();
  const database=new DatabaseSync(':memory:');let sqliteVersion:string;
  try{sqliteVersion=String((database.prepare('select sqlite_version() version').get() as {version:string}).version)}finally{database.close()}
  let postgresVersion='unavailable (no local managed PostgreSQL cache in smoke tier)',synchronousCommit='unavailable',wal='unavailable';
  if(tier!=='smoke'||hasLocalManagedPostgresCache()){
    const postgres=await pgRuntimeFixture();
    try{const data=await postgres.pool.query("SELECT version(), current_setting('synchronous_commit') AS synchronous_commit, current_setting('wal_level') AS wal_level, current_setting('wal_buffers') AS wal_buffers");postgresVersion=String(data.rows[0].version);synchronousCommit=String(data.rows[0].synchronous_commit);wal=JSON.stringify({level:data.rows[0].wal_level,buffers:data.rows[0].wal_buffers})}finally{await postgres.pool.end();await postgres.close()}
  }
  const result={schema:'bench-1000x/profile/v1',gitCommitSha:git('rev-parse','HEAD'),os:{platform:process.platform,release:(await import('node:os')).release(),arch:process.arch,cpuCount:(await import('node:os')).cpus().length,totalMemoryBytes:totalmem()},filesystem:{blockSize:filesystem.bsize,blocks:filesystem.blocks,device:filesystem.type},nodeVersion:process.version,postgresVersion,sqliteVersion,synchronousCommit,wal,dataset,seed,cacheState:{cold:'process-local synthetic fresh paths',warm:'same fixture repeated requests'},durationMs:Date.now()-Date.parse(startedAt),rejectionRate:null,latencyMs:{p50:null,p95:null,p99:null},eventLoopDelayMs:{p50:null,p95:null,p99:null},walBytes:null,fileDescriptorCount:null,outboxBacklog:{p50:null,p95:null,p99:null},peakRssBytes:process.resourceUsage().maxRSS*1024,host:hostname(),interfaceCount:Object.keys(interfaces).length,runSeedDigest:createHash('sha256').update(seed).digest('hex')};
  return result;
}
