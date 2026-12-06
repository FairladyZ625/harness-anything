// harness-test-tier: contract
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import test from "node:test";

test(
  "Windows source installer preflight matches only the install's Electron executable",
  {
    skip: process.platform === "win32" ? false : "requires Windows PowerShell path semantics and CIM process paths",
  },
  () => {
    const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const modulePath = path
      .join(repositoryRoot, "scripts", "install-source-windows-preflight.psm1")
      .replaceAll("'", "''");
    const installerSource = readFileSync(path.join(repositoryRoot, "scripts", "install-source.ps1"), "utf8");
    assert.ok(
      installerSource.indexOf("Test-SourceElectronProcess") <
        installerSource.indexOf("@('ci', '--no-audit', '--no-fund')"),
      "Electron occupancy preflight must run before npm ci",
    );
    const command = [
      `$ErrorActionPreference = 'Stop'`,
      `Import-Module '${modulePath}' -Force`,
      `$target = 'E:\\tools\\harness-anything\\node_modules\\electron\\dist\\electron.exe'`,
      `$matching = @([pscustomobject]@{ Name = 'electron.exe'; ExecutablePath = 'e:\\TOOLS\\HARNESS-ANYTHING\\node_modules\\electron\\dist\\electron.exe' })`,
      `$unrelated = @([pscustomobject]@{ Name = 'electron.exe'; ExecutablePath = 'C:\\other-app\\electron.exe' })`,
      `if (-not (Test-SourceElectronProcess -ElectronBinary $target -Processes $matching)) { throw 'matching install was missed' }`,
      `if (Test-SourceElectronProcess -ElectronBinary $target -Processes $unrelated) { throw 'unrelated Electron was matched' }`,
    ].join("; ");
    execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command],
      { stdio: "pipe" },
    );
    assert.ok(true);
  },
);
