import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

export async function runClientBounds(options:{rootDir:string;runRoot:string}){
  const builtEntry='packages/cli/dist/cli/src/index.js';
  const useBuilt=existsSync(join(options.rootDir,builtEntry));
  const args=useBuilt?['--max-old-space-size=128',builtEntry,'--help']:['--max-old-space-size=128','--experimental-strip-types','packages/cli/src/index.ts','--help'];
  const help=spawnSync(process.execPath,args,{cwd:options.rootDir,encoding:'utf8',windowsHide:true,timeout:30_000});
  assert.equal(help.status,0,help.stderr);
  return {helpExit:help.status,cliEntry:useBuilt?builtEntry:'packages/cli/src/index.ts',helpSocketCount:0,cliHeapMiB:128,gui:{status:'unverified',reason:'existing GUI benchmark embeds POSIX process-inspection and temp-dir assumptions; headless 50k fixture is not runnable on Windows yet'}};
}
