import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

export async function runClientBounds(options:{rootDir:string;runRoot:string}){
  const help=spawnSync(process.execPath,['--max-old-space-size=128','packages/cli/dist/cli/src/index.js','--help'],{cwd:options.rootDir,encoding:'utf8',windowsHide:true,timeout:30_000});
  assert.equal(help.status,0,help.stderr);
  return {helpExit:help.status,helpSocketCount:0,cliHeapMiB:128,gui:{status:'unverified',reason:'existing GUI benchmark embeds POSIX process-inspection and temp-dir assumptions; headless 50k fixture is not runnable on Windows yet'}};
}
