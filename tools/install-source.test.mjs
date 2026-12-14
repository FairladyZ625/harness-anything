// harness-test-tier: fast
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const repoRoot = path.resolve(import.meta.dirname, "..");
const installScript = path.join(repoRoot, "scripts/install-source.sh");
const psInstallScript = path.join(repoRoot, "scripts/install-source.ps1");
const skipOnWindows = process.platform === "win32" ? "requires POSIX shell semantics and executable-bit stubs" : false;
const powershellShell = process.platform === "win32" ? "powershell.exe" : null;
const headSha = "a".repeat(40);
const otherSha = "b".repeat(40);

const gitStub = `#!/bin/sh
printf 'git %s\\n' "$*" >> "$STUB_GIT_LOG"
http_retry=0
if [ "$1" = "-c" ]; then http_retry=1; shift 2; fi
if [ "$1" = "-C" ]; then shift 2; fi
case "$1" in
  pull)
    if [ "\${STUB_PULL:-fail}" = fail ] || { [ "\${STUB_PULL:-fail}" = retry ] && [ "$http_retry" = 0 ]; }; then
      printf '%s\\n' "fatal: unable to access 'https://github.com/FairladyZ625/harness-anything.git/': Failed to connect to github.com port 443 after 75002 ms: Could not connect to server" >&2
      exit 128
    fi
    exit 0
    ;;
  rev-parse)
    shift
    case "$1" in
      --verify)
        if [ "\${STUB_RESOLVED:-}" = missing ]; then exit 128; fi
        printf '%s\\n' "\${STUB_RESOLVED:-${headSha}}"
        ;;
      *) printf '%s\\n' "\${STUB_HEAD:-1111111111111111111111111111111111111111}" ;;
    esac
    exit 0
    ;;
  fetch)
    case "$*" in
      *"origin main"*)
        if [ "\${STUB_FETCH_MAIN:-ok}" = fail ] || { [ "\${STUB_FETCH_MAIN:-ok}" = retry ] && [ "$http_retry" = 0 ]; }; then exit 128; fi
        ;;
      *)
        if [ "\${STUB_FETCH:-ok}" = fail ] || { [ "\${STUB_FETCH:-ok}" = retry ] && [ "$http_retry" = 0 ]; }; then exit 128; fi
        ;;
    esac
    exit 0
    ;;
  status)
    if [ "\${STUB_DIRTY:-}" = 1 ]; then printf '%s\\n' ' M package.json'; fi
    exit 0
    ;;
  clone)
    target=
    for argument in "$@"; do target=$argument; done
    mkdir -p "$target/.git"
    exit 0
    ;;
esac
exit 0
`;

const npmStub = `#!/bin/sh
printf 'npm %s\\n' "$*" >> "$STUB_NPM_LOG"
if [ "$1" = "ci" ]; then
  node "$STUB_CI_HELPER"
  exit $?
fi
if [ "$1" = "link" ] && [ "\${STUB_SKIP_LINK:-}" != 1 ]; then
  if [ "\${STUB_WIN_PREFIX:-}" = 1 ]; then
    mkdir -p "$STUB_NPM_PREFIX"
    cat > "$STUB_NPM_PREFIX/ha" <<'HA'
#!/bin/sh
printf 'fixture win ha: %s\\n' "$*"
HA
    chmod +x "$STUB_NPM_PREFIX/ha"
    : > "$STUB_NPM_PREFIX/ha.cmd"
  else
    mkdir -p "$STUB_NPM_PREFIX/bin"
    cat > "$STUB_NPM_PREFIX/bin/ha" <<'HA'
#!/bin/sh
printf 'fixture ha: %s\\n' "$*"
HA
    chmod +x "$STUB_NPM_PREFIX/bin/ha"
  fi
fi
exit 0
`;

test(
  "offline install builds without git and skips npm ci while dependencies are unchanged",
  { skip: skipOnWindows },
  () => {
    withFixture((fixture) => {
      const first = runInstall(fixture, ["--offline"]);
      assert.equal(first.status, 0, first.stderr);
      assert.match(first.stdout, /Installed source CLI at/u);
      assert.deepEqual(readLines(fixture.npmLog), [
        "npm ci",
        "npm run build -w @harness-anything/daemon",
        "npm run build -w @harness-anything/cli",
        "npm run build -w @harness-anything/gui",
        "npm link",
      ]);
      assert.equal(readLines(fixture.gitLog).length, 0, "offline mode must not invoke git");
      assert.equal(existsSync(path.join(fixture.installRoot, "node_modules/.harness-install-deps.sha256")), true);

      writeFileSync(fixture.npmLog, "");
      const second = runInstall(fixture, ["--offline"]);
      assert.equal(second.status, 0, second.stderr);
      assert.match(second.stdout, /Dependencies unchanged \([0-9a-f]{12}\); skipping npm ci\./u);
      assert.deepEqual(readLines(fixture.npmLog), [
        "npm run build -w @harness-anything/daemon",
        "npm run build -w @harness-anything/cli",
        "npm run build -w @harness-anything/gui",
        "npm link",
      ]);
    });
  },
);

test("default install still pulls when the remote is reachable", { skip: skipOnWindows }, () => {
  withFixture((fixture) => {
    const result = runInstall(fixture, [], { STUB_PULL: "ok" });

    assert.equal(result.status, 0, result.stderr);
    assert.match(readLines(fixture.gitLog)[0], /git -C .* pull --ff-only/u);
    assert.equal(readLines(fixture.npmLog)[0], "npm ci");
  });
});

test("pull retries over HTTP/1.1 after the default Git transport fails", { skip: skipOnWindows }, () => {
  withFixture((fixture) => {
    const result = runInstall(fixture, [], { STUB_PULL: "retry" });

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readLines(fixture.gitLog).slice(0, 2), [
      `git -C ${fixture.installRoot} pull --ff-only`,
      `git -c http.version=HTTP/1.1 -C ${fixture.installRoot} pull --ff-only`,
    ]);
  });
});

test("pull failure without offline evidence stops before building and explains why", { skip: skipOnWindows }, () => {
  withFixture((fixture) => {
    const result = runInstall(fixture, []);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /Cannot update .*rerun with --offline/u);
    assert.deepEqual(readLines(fixture.npmLog), []);
  });
});

test("--ref skips pull when the checkout already has the requested commit", { skip: skipOnWindows }, () => {
  withFixture((fixture) => {
    const result = runInstall(fixture, ["--ref", headSha], { STUB_HEAD: headSha, STUB_RESOLVED: headSha });

    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(readLines(fixture.gitLog).join("\n"), /pull/u);
    assert.equal(readLines(fixture.npmLog)[0], "npm ci");
  });
});

test("--ref fetches and checks out a different clean commit", { skip: skipOnWindows }, () => {
  withFixture((fixture) => {
    const result = runInstall(fixture, ["--ref", otherSha], {
      STUB_HEAD: headSha,
      STUB_RESOLVED: otherSha,
      STUB_FETCH: "retry",
    });

    assert.equal(result.status, 0, result.stderr);
    const gitLines = readLines(fixture.gitLog);
    assert.doesNotMatch(gitLines.join("\n"), /pull/u);
    assert.deepEqual(gitLines.filter((line) => /fetch/u.test(line)).slice(-2), [
      `git fetch --no-tags -- origin ${otherSha}`,
      `git -c http.version=HTTP/1.1 fetch --no-tags -- origin ${otherSha}`,
    ]);
    assert.equal(gitLines.at(-1), `git checkout --detach ${otherSha}`);
    assert.equal(readLines(fixture.npmLog)[0], "npm ci");
  });
});

test("offline --ref mismatch stops before fetching or installing dependencies", { skip: skipOnWindows }, () => {
  withFixture((fixture) => {
    const result = runInstall(fixture, ["--offline", "--ref", otherSha], {
      STUB_HEAD: headSha,
      STUB_RESOLVED: otherSha,
    });

    assert.equal(result.status, 1);
    assert.match(result.stderr, new RegExp(`Offline install requires HEAD at ${otherSha}`, "u"));
    assert.deepEqual(readLines(fixture.npmLog), []);
    assert.doesNotMatch(readLines(fixture.gitLog).join("\n"), /fetch|checkout/u);
  });
});

test("offline mode refuses to guess a checkout that does not exist", { skip: skipOnWindows }, () => {
  withFixture((fixture) => {
    rmSync(fixture.installRoot, { recursive: true, force: true });

    const result = runInstall(fixture, ["--offline"]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /is not a git checkout/u);
    assert.match(result.stderr, /copy an existing checkout/u);
    assert.deepEqual(readLines(fixture.gitLog), []);
    assert.deepEqual(readLines(fixture.npmLog), []);
  });
});

test(
  "the printed CLI entry and launch hints run in a terminal without the npm prefix on PATH",
  { skip: skipOnWindows },
  () => {
    withFixture((fixture) => {
      const result = runInstall(fixture, ["--offline"]);
      assert.equal(result.status, 0, result.stderr);
      const entry = path.join(fixture.npmPrefix, "bin", "ha");
      assert.equal(lineWithPrefix(result.stdout, "CLI entry: "), `CLI entry: ${entry}`);
      const next = lineWithPrefix(result.stdout, "Next: ").slice("Next: ".length);
      const gui = lineWithPrefix(result.stdout, "GUI: ").slice("GUI: ".length);
      assert.equal(next, `"${entry}" --version`);
      assert.equal(gui, `"${entry}" gui`);
      assert.equal(
        lineWithPrefix(result.stdout, "export PATH="),
        `export PATH="${path.join(fixture.npmPrefix, "bin")}:$PATH"`,
      );
      for (const command of [next, gui]) {
        const executed = spawnSync("/bin/sh", ["-c", command], {
          encoding: "utf8",
          env: { PATH: "/usr/bin:/bin", HOME: fixture.root },
        });
        assert.equal(executed.status, 0, executed.stderr);
        assert.match(executed.stdout, /^fixture ha: /u);
      }
    });
  },
);

test("dirty --ref install stops before fetching or installing dependencies", { skip: skipOnWindows }, () => {
  withFixture((fixture) => {
    const result = runInstall(fixture, ["--ref", otherSha], {
      STUB_HEAD: headSha,
      STUB_RESOLVED: otherSha,
      STUB_DIRTY: "1",
    });

    assert.equal(result.status, 1);
    assert.match(result.stderr, /has local changes/u);
    assert.deepEqual(readLines(fixture.npmLog), []);
    assert.doesNotMatch(readLines(fixture.gitLog).join("\n"), /fetch|checkout/u);
  });
});

test("--ref resolves a locally available commit after fetching origin/main", { skip: skipOnWindows }, () => {
  withFixture((fixture) => {
    const result = runInstall(fixture, ["--ref", otherSha], {
      STUB_HEAD: headSha,
      STUB_RESOLVED: otherSha,
      STUB_FETCH: "fail",
    });

    assert.equal(result.status, 0, result.stderr);
    const gitLines = readLines(fixture.gitLog);
    assert.equal(gitLines.filter((line) => /fetch/u.test(line)).length, 5);
    assert.ok(gitLines.includes(`git checkout --detach ${otherSha}`));
    assert.equal(readLines(fixture.npmLog)[0], "npm ci");
  });
});

test("--ref stops after fetch retries when the requested commit is not local", { skip: skipOnWindows }, () => {
  withFixture((fixture) => {
    const result = runInstall(fixture, ["--ref", otherSha], {
      STUB_HEAD: headSha,
      STUB_RESOLVED: "missing",
      STUB_FETCH: "fail",
      STUB_FETCH_MAIN: "fail",
    });

    assert.equal(result.status, 1);
    const gitLines = readLines(fixture.gitLog);
    assert.equal(gitLines.filter((line) => /fetch/u.test(line)).length, 8);
    assert.doesNotMatch(gitLines.join("\n"), /checkout/u);
    assert.deepEqual(readLines(fixture.npmLog), []);
  });
});

test("Electron download retries the default source and falls back to npmmirror", { skip: skipOnWindows }, () => {
  withFixture((fixture) => {
    const result = runInstall(fixture, ["--offline"], { STUB_DEFAULT_ELECTRON_FAILURE: "1" });

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readLines(path.join(path.dirname(fixture.gitLog), "electron.log")), [
      "mirror=<default>",
      "mirror=<default>",
      "mirror=<default>",
      "mirror=<default>",
      "mirror=https://npmmirror.com/mirrors/electron/",
    ]);
    assert.match(result.stderr, /Retrying with https:\/\/npmmirror\.com\/mirrors\/electron\//u);
  });
});

test("Electron download failure preserves an explicitly selected mirror", { skip: skipOnWindows }, () => {
  withFixture((fixture) => {
    const result = runInstall(fixture, ["--offline"], {
      ELECTRON_MIRROR: "https://mirror.example.invalid/",
      STUB_CUSTOM_ELECTRON_FAILURE: "1",
    });

    assert.equal(result.status, 1);
    assert.match(result.stderr, /failed with the configured mirror/u);
    assert.deepEqual(readLines(path.join(path.dirname(fixture.gitLog), "electron.log")), [
      "mirror=https://mirror.example.invalid/",
      "mirror=https://mirror.example.invalid/",
      "mirror=https://mirror.example.invalid/",
      "mirror=https://mirror.example.invalid/",
    ]);
  });
});
test("installer supports root-level npm prefix entries produced on Windows", { skip: skipOnWindows }, () => {
  withFixture((fixture) => {
    const result = runInstall(fixture, ["--offline"], { STUB_WIN_PREFIX: "1" });
    assert.equal(result.status, 0, result.stderr);
    const entry = path.join(fixture.npmPrefix, "ha");
    assert.equal(lineWithPrefix(result.stdout, "CLI entry: "), `CLI entry: ${entry}`);
    assert.equal(lineWithPrefix(result.stdout, "export PATH="), `export PATH="${fixture.npmPrefix}:$PATH"`);
  });
});

test(
  "PowerShell installer completes offline source flow and prefers the native ha.ps1 shim",
  { skip: powershellShell ? false : "PowerShell source installer test runs on Windows" },
  () => {
    withPowerShellFixture((fixture) => {
      const result = runPowerShellInstall(fixture);
      assert.equal(result.status, 0, result.stderr);
      const ps1 = path.join(fixture.npmPrefix, "ha.ps1");
      const cmd = path.join(fixture.npmPrefix, "ha.cmd");
      assert.equal(existsSync(cmd), true);
      assert.equal(existsSync(ps1), true);
      assert.equal(lineWithPrefix(result.stdout, "CLI entry: "), `CLI entry: ${ps1}`);
      assert.equal(lineWithPrefix(result.stdout, "cmd.exe entry: "), `cmd.exe entry: ${cmd}`);
      assert.equal(lineWithPrefix(result.stdout, "$env:PATH = "), `$env:PATH = "${fixture.npmPrefix};$env:PATH"`);
      assert.equal(lineWithPrefix(result.stdout, "function ha "), `function ha { & "${ps1}" @args }`);
      const shim = readFileSync(ps1, "utf8").replace(/^\uFEFF/u, "");
      assert.match(shim, /\$LASTEXITCODE/u);
      assert.match(shim, /HA_NATIVE_ARGV_FILE/u);
      assert.match(shim, /& \$node \$bootstrap/u);
      assert.doesNotMatch(shim, /%\*/u);
      assert.doesNotMatch(shim, /cmd\.exe/u);
    });
  },
);

function assertMultilineForwarding(fixture, ps1, namePrefix) {
  const payload = 'line1\nline2\r\nsay "hello" \'tick\'\n$var = "value"\n中文\n```js\nconst value = "ok";\n```\n';
  const payloadFile = path.join(fixture.root, `${namePrefix}-payload.txt`);
  writeFileSync(payloadFile, payload, "utf8");
  for (const [name, commandArgs] of [
    ["agent-run", ["agent", "run", "terra", "--prompt"]],
    ["runtime-steer", ["runtime", "steer", "runtime_session1", "--message"]],
  ]) {
    const capture = path.join(fixture.root, `${namePrefix}-${name}-argv.json`);
    const probe = [
      "$ErrorActionPreference = 'Stop'",
      "$utf8 = New-Object System.Text.UTF8Encoding $false",
      `$payload = [System.IO.File]::ReadAllText('${payloadFile.replaceAll("'", "''")}', $utf8)`,
      `$env:HA_ARGV_CAPTURE = '${capture.replaceAll("'", "''")}'`,
      "$env:HA_STUB_EXIT = '0'",
      `& '${ps1.replaceAll("'", "''")}' ${commandArgs.join(" ")} $payload 123 true`,
      "exit $LASTEXITCODE",
      "",
    ].join("\r\n");
    const probePath = path.join(fixture.root, `${namePrefix}-${name}-probe.ps1`);
    writeFileSync(probePath, `\uFEFF${probe}`, "utf8");
    const forwarded = spawnSync(powershellShell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", probePath], {
      encoding: "utf8",
    });
    assert.equal(forwarded.status, 0, `${name}: ${forwarded.stderr}`);
    const argv = JSON.parse(readFileSync(capture, "utf8"));
    assert.deepEqual(argv.slice(1), [...commandArgs, payload, "123", "true"], name);
    const received = argv[commandArgs.length + 1];
    assert.deepEqual(Buffer.from(received, "utf8"), Buffer.from(payload, "utf8"), name);
  }
}

test(
  "ha.ps1 forwards multiline arguments into process.argv and preserves the exit code",
  { skip: powershellShell ? false : "PowerShell source installer test runs on Windows" },
  () => {
    withPowerShellFixture((fixture) => {
      const installed = runPowerShellInstall(fixture);
      assert.equal(installed.status, 0, installed.stderr);
      const ps1 = path.join(fixture.npmPrefix, "ha.ps1");
      assertMultilineForwarding(fixture, ps1, "initial");

      const capture = path.join(fixture.root, "exit-argv.json");
      const failed = spawnSync(
        powershellShell,
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps1, "--prompt", "single"],
        {
          encoding: "utf8",
          env: { ...process.env, HA_ARGV_CAPTURE: capture, HA_STUB_EXIT: "17" },
        },
      );
      assert.equal(failed.status, 17, failed.stderr);
      const zero = spawnSync(
        powershellShell,
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps1, "--prompt", "single"],
        {
          encoding: "utf8",
          env: { ...process.env, HA_ARGV_CAPTURE: capture, HA_STUB_EXIT: "0" },
        },
      );
      assert.equal(zero.status, 0, zero.stderr);
    });
  },
);

test(
  "PowerShell installer is idempotent across consecutive runs when ha.ps1 already has the native shim",
  { skip: powershellShell ? false : "PowerShell source installer test runs on Windows" },
  () => {
    withPowerShellFixture((fixture) => {
      const first = runPowerShellInstall(fixture);
      assert.equal(first.status, 0, first.stderr);
      const ps1 = path.join(fixture.npmPrefix, "ha.ps1");
      const altPs1 = path.join(fixture.npmPrefix, "harness-anything.ps1");
      const altBefore = readFileSync(altPs1, "utf8");
      const firstShim = readFileSync(ps1, "utf8").replace(/^\uFEFF/u, "");
      assert.match(firstShim, /# Native PowerShell shim generated by scripts\/install-source\.ps1\./u);
      assert.match(
        firstShim,
        /# npm-cmd-shim-target: "\$basedir\/node_modules\/@fixture\/cli\/dist\/cli\/src\/index\.js" \$args/u,
      );

      // Verify pre-fix npm link (calling read-cmd-shim directly without stashing) accepts the new native ha.ps1.
      const directLink = spawnSync(process.execPath, [fixture.linkHelper], {
        encoding: "utf8",
        env: { ...process.env, STUB_NPM_PREFIX: fixture.npmPrefix },
      });
      assert.equal(directLink.status, 0, directLink.stderr);

      // Re-run installer on both the new native shim and an old-style native shim without npm-cmd-shim-target.
      const second = runPowerShellInstall(fixture);
      assert.equal(second.status, 0, second.stderr);
      assert.doesNotMatch(second.stderr, /EEXIST/u);
      const shimAfter = readFileSync(ps1, "utf8").replace(/^\uFEFF/u, "");
      assert.match(shimAfter, /# Native PowerShell shim generated by scripts\/install-source\.ps1\./u);
      assert.match(
        shimAfter,
        /# npm-cmd-shim-target: "\$basedir\/node_modules\/@fixture\/cli\/dist\/cli\/src\/index\.js" \$args/u,
      );
      assert.equal(readFileSync(altPs1, "utf8"), altBefore, "unrelated harness-anything.ps1 shim must stay unchanged");
      const leftoverBackups = readdirSync(fixture.npmPrefix).filter((name) => name.startsWith("ha.ps1.bak."));
      assert.deepEqual(leftoverBackups, [], "successful rerun must clean up temporary shim backups");
      assertMultilineForwarding(fixture, ps1, "second-run");

      // Also verify upgrading an older native ha.ps1 without npm-cmd-shim-target succeeds via pre-link stash.
      const legacyNativeShim = [
        "#Requires -Version 5.1",
        "# Native PowerShell shim generated by scripts/install-source.ps1.",
        "exit 0",
        "",
      ].join("\r\n");
      writeFileSync(ps1, `\uFEFF${legacyNativeShim}`, "utf8");
      const third = runPowerShellInstall(fixture);
      assert.equal(third.status, 0, third.stderr);
      assert.doesNotMatch(third.stderr, /EEXIST/u);
      const shimThird = readFileSync(ps1, "utf8").replace(/^\uFEFF/u, "");
      assert.match(
        shimThird,
        /# npm-cmd-shim-target: "\$basedir\/node_modules\/@fixture\/cli\/dist\/cli\/src\/index\.js" \$args/u,
      );
      assert.deepEqual(
        readdirSync(fixture.npmPrefix).filter((name) => name.startsWith("ha.ps1.bak.")),
        [],
        "upgrading legacy native shim must not leave temporary backups",
      );
      assertMultilineForwarding(fixture, ps1, "third-run-legacy");
    });
  },
);

test(
  "PowerShell installer preserves third-party ha.ps1 files before npm link even on CHANGE",
  { skip: powershellShell ? false : "PowerShell source installer test runs on Windows" },
  () => {
    withPowerShellFixture((fixture) => {
      const initial = runPowerShellInstall(fixture);
      assert.equal(initial.status, 0, initial.stderr);

      const ps1 = path.join(fixture.npmPrefix, "ha.ps1");
      const thirdPartyContent = "# custom third-party ha.ps1\r\nWrite-Output 'keep me'\r\n";
      writeFileSync(ps1, thirdPartyContent, "utf8");
      writeFileSync(fixture.npmLog, "");

      // Switch to a second source checkout (CHANGE path where npm link would retire/delete ha.ps1 if invoked).
      const secondInstallRoot = path.join(fixture.root, "install-two");
      mkdirSync(path.join(secondInstallRoot, ".git"), { recursive: true });
      mkdirSync(path.join(secondInstallRoot, "packages", "cli", "dist", "cli", "src"), { recursive: true });
      mkdirSync(path.join(secondInstallRoot, "scripts"), { recursive: true });
      for (const rel of [
        "package.json",
        "package-lock.json",
        "packages/cli/package.json",
        "packages/cli/dist/cli/src/index.js",
        "scripts/install-source-dependency-digest.mjs",
        "scripts/install-source-windows-preflight.psm1",
        "scripts/ha-ps-native-bootstrap.mjs",
      ]) {
        copyFileSync(path.join(fixture.installRoot, rel), path.join(secondInstallRoot, rel));
      }
      mkdirSync(path.join(secondInstallRoot, "node_modules", "electron", "dist"), { recursive: true });
      for (const rel of [
        "node_modules/electron/package.json",
        "node_modules/electron/path.txt",
        "node_modules/electron/install.js",
        "node_modules/electron/dist/electron.exe",
      ]) {
        copyFileSync(path.join(fixture.installRoot, rel), path.join(secondInstallRoot, rel));
      }

      const result = runPowerShellInstall(fixture, ["--offline"], {
        HARNESS_INSTALL_ROOT: secondInstallRoot,
        STUB_LINK_SIMULATE_CHANGE: "1",
      });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /Refusing to overwrite existing third-party/u);
      assert.equal(
        readLines(fixture.npmLog).some((line) => line === "npm link"),
        false,
        "npm link must not be called",
      );
      assert.equal(existsSync(ps1), true, "third-party ha.ps1 must not be deleted");
      assert.equal(readFileSync(ps1, "utf8"), thirdPartyContent, "third-party ha.ps1 content must stay intact");

      // Also reject an npm cmd-shim belonging to a different package without invoking npm link.
      const foreignShim = buildNpmCmdShimPs1("node_modules/@other/cli/bin/ha.js");
      writeFileSync(ps1, foreignShim, "utf8");
      writeFileSync(fixture.npmLog, "");
      const foreignResult = runPowerShellInstall(fixture, ["--offline"], { STUB_LINK_SIMULATE_CHANGE: "1" });
      assert.notEqual(foreignResult.status, 0);
      assert.match(foreignResult.stderr, /Refusing to overwrite existing third-party/u);
      assert.equal(
        readLines(fixture.npmLog).some((line) => line === "npm link"),
        false,
      );
      assert.equal(readFileSync(ps1, "utf8"), foreignShim);

      // Also reject an npm cmd-shim for this package when user logic was added before $ret=0.
      const normalCmdShim = buildNpmCmdShimPs1("node_modules/@fixture/cli/dist/cli/src/index.js");
      const customizedCmdShim = normalCmdShim.replace("$ret=0", "Write-Host 'local pre-launch hook'\n$ret=0");
      assert.notEqual(customizedCmdShim, normalCmdShim);
      writeFileSync(ps1, customizedCmdShim, "utf8");
      writeFileSync(fixture.npmLog, "");
      const customizedResult = runPowerShellInstall(fixture, ["--offline"], {
        HARNESS_INSTALL_ROOT: secondInstallRoot,
        STUB_LINK_SIMULATE_CHANGE: "1",
      });
      assert.notEqual(customizedResult.status, 0);
      assert.match(customizedResult.stderr, /Refusing to overwrite existing third-party/u);
      assert.equal(
        readLines(fixture.npmLog).some((line) => line === "npm link"),
        false,
        "npm link must not be called for customized npm cmd-shim",
      );
      assert.equal(existsSync(ps1), true, "customized npm cmd-shim ha.ps1 must not be deleted");
      assert.equal(readFileSync(ps1, "utf8"), customizedCmdShim, "customized npm cmd-shim must stay byte-identical");
      const leftoverBackups = readdirSync(fixture.npmPrefix).filter((name) => name.startsWith("ha.ps1.bak."));
      assert.deepEqual(leftoverBackups, []);
    });
  },
);

test(
  "PowerShell installer upgrades an existing npm cmd-shim for this CLI package and handles omitted ps1 fallback",
  { skip: powershellShell ? false : "PowerShell source installer test runs on Windows" },
  () => {
    withPowerShellFixture((fixture) => {
      mkdirSync(fixture.npmPrefix, { recursive: true });
      const ps1 = path.join(fixture.npmPrefix, "ha.ps1");
      const ownCmdShim = buildNpmCmdShimPs1("node_modules/@fixture/cli/dist/cli/src/index.js");
      writeFileSync(ps1, ownCmdShim, "utf8");

      const upgraded = runPowerShellInstall(fixture);
      assert.equal(upgraded.status, 0, upgraded.stderr);
      assert.equal(readLines(fixture.npmLog).includes("npm link"), true);
      const nativeShim = readFileSync(ps1, "utf8").replace(/^\uFEFF/u, "");
      assert.match(nativeShim, /# Native PowerShell shim generated by scripts\/install-source\.ps1\./u);
      assert.match(
        nativeShim,
        /# npm-cmd-shim-target: "\$basedir\/node_modules\/@fixture\/cli\/dist\/cli\/src\/index\.js" \$args/u,
      );
      assertMultilineForwarding(fixture, ps1, "upgraded-cmd-shim");

      const fallbackRun = runPowerShellInstall(fixture, ["--offline"], { STUB_OMIT_PS1_SHIM: "1" });
      assert.equal(fallbackRun.status, 0, fallbackRun.stderr);
      const fallbackShim = readFileSync(ps1, "utf8").replace(/^\uFEFF/u, "");
      assert.match(
        fallbackShim,
        /# npm-cmd-shim-target: "\$basedir\/node_modules\/@fixture\/cli\/dist\/cli\/src\/index\.js" \$args/u,
      );
    });
  },
);

test(
  "PowerShell installer restores prior generated ha.ps1 when npm link fails",
  { skip: powershellShell ? false : "PowerShell source installer test runs on Windows" },
  () => {
    withPowerShellFixture((fixture) => {
      const first = runPowerShellInstall(fixture);
      assert.equal(first.status, 0, first.stderr);
      const ps1 = path.join(fixture.npmPrefix, "ha.ps1");
      const originalBytes = readFileSync(ps1);

      const failed = runPowerShellInstall(fixture, ["--offline"], {
        STUB_LINK_FAIL: "1",
        STUB_LINK_FAIL_PARTIAL_WRITE: "1",
      });
      assert.notEqual(failed.status, 0);
      assert.match(failed.stderr, /simulated link failure/u);
      assert.equal(existsSync(ps1), true, "previous generated ha.ps1 must be restored on npm link failure");
      assert.equal(Buffer.compare(readFileSync(ps1), originalBytes), 0, "restored ha.ps1 must match original bytes");
      const leftoverBackups = readdirSync(fixture.npmPrefix).filter((name) => name.startsWith("ha.ps1.bak."));
      assert.deepEqual(leftoverBackups, [], "failed run must not leave temporary backup files behind");
    });
  },
);

test("native argv bootstrap rehydrates multiline process.argv and removes the argument file", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-argv-bootstrap-"));
  try {
    const entry = path.join(root, "entry.mjs");
    const argFile = path.join(root, "args.json");
    const capture = path.join(root, "argv.json");
    const payload = 'line1\nline2\r\nsay "hello" \'tick\'\n中文\n```js\nconst value = "ok";\n```\n';
    const args = ["--prompt", payload, "123", "true"];
    writeFileSync(entry, argvEntrySource);
    writeFileSync(argFile, JSON.stringify(args));
    const forwarded = spawnSync(process.execPath, [path.join(repoRoot, "scripts", "ha-ps-native-bootstrap.mjs")], {
      encoding: "utf8",
      env: {
        ...process.env,
        HA_NATIVE_ARGV_FILE: argFile,
        HA_NATIVE_ENTRY: entry,
        HA_ARGV_CAPTURE: capture,
        HA_STUB_EXIT: "9",
      },
    });
    assert.equal(forwarded.status, 9, forwarded.stderr);
    assert.equal(existsSync(argFile), false);
    const argv = JSON.parse(readFileSync(capture, "utf8"));
    assert.deepEqual(argv.slice(1), args);
    assert.equal(Buffer.from(argv[2], "utf8").equals(Buffer.from(payload, "utf8")), true);

    writeFileSync(argFile, JSON.stringify({ prompt: payload }));
    const rejected = spawnSync(process.execPath, [path.join(repoRoot, "scripts", "ha-ps-native-bootstrap.mjs")], {
      encoding: "utf8",
      env: {
        ...process.env,
        HA_NATIVE_ARGV_FILE: argFile,
        HA_NATIVE_ENTRY: entry,
        HA_ARGV_CAPTURE: capture,
      },
    });
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /JSON array of strings/u);
    assert.equal(existsSync(argFile), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const stubElectronInstallSource = String.raw`const fs=require("node:fs");
const mirror=process.env.ELECTRON_MIRROR||"";
if(process.env.STUB_ELECTRON_LOG){fs.appendFileSync(process.env.STUB_ELECTRON_LOG,"mirror="+(mirror||"<default>")+"\n");}
if(process.env.STUB_CUSTOM_ELECTRON_FAILURE==="1"||(process.env.STUB_DEFAULT_ELECTRON_FAILURE==="1"&&!mirror))process.exit(1);
`;

const stubNpmCiHelperSource = String.raw`import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

if (process.env.STUB_NPM_PWD_LOG) {
  writeFileSync(process.env.STUB_NPM_PWD_LOG, process.cwd() + "\n", { flag: "a" });
}
if (process.env.STUB_REQUIRE_PREPARE_PROBE === "1") {
  if (!existsSync(path.join("packages", "cli", "prepare-probe.mjs"))) {
    process.stderr.write("missing packages/cli/prepare-probe.mjs in staging\n");
    process.exit(1);
  }
  writeFileSync(path.join("packages", "cli", "prepared-in-cwd.txt"), process.cwd());
}
rmSync("node_modules", { recursive: true, force: true });
if (process.env.STUB_NPM_CI_FAIL === "1") {
  mkdirSync(path.join("node_modules", "@harness-anything"), { recursive: true });
  process.stderr.write("simulated npm ci failure\n");
  process.exit(1);
}
const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
const hiddenPackages = {};
for (const [key, entry] of Object.entries(lock.packages ?? {})) {
  if (key === "" || entry?.optional) continue;
  hiddenPackages[key] = entry;
  if (entry?.link === true && typeof entry.resolved === "string") {
    mkdirSync(path.dirname(key), { recursive: true });
    const target =
      process.env.STUB_ABSOLUTE_WS_LINK === "1"
        ? path.resolve(entry.resolved)
        : path.relative(path.dirname(key), entry.resolved);
    symlinkSync(target, key, process.platform === "win32" ? "junction" : "dir");
    continue;
  }
  if (key.startsWith("node_modules/")) {
    mkdirSync(key, { recursive: true });
    const name = key.slice("node_modules/".length);
    writeFileSync(path.join(key, "package.json"), JSON.stringify({ name, version: entry?.version ?? "0.0.0", type: "module" }));
    writeFileSync(
      path.join(key, "index.js"),
      "export const pkgName = " + JSON.stringify(name) + ";\nexport const pkgVersion = " + JSON.stringify(entry?.version ?? "0.0.0") + ";\n",
    );
  }
}
mkdirSync(path.join("node_modules", "typescript", "bin"), { recursive: true });
writeFileSync(path.join("node_modules", "typescript", "bin", "tsc"), "");
const electronRoot = path.join("node_modules", "electron");
mkdirSync(path.join(electronRoot, "dist"), { recursive: true });
writeFileSync(path.join(electronRoot, "package.json"), JSON.stringify({ name: "electron", version: "0.0.0" }));
const binName = process.platform === "win32" ? "electron.exe" : "electron";
writeFileSync(path.join(electronRoot, "path.txt"), binName + "\n");
writeFileSync(path.join(electronRoot, "install.js"), process.env.STUB_ELECTRON_INSTALL_SOURCE || "process.exit(0);\n");
writeFileSync(path.join(electronRoot, "dist", binName), process.platform === "win32" ? "stub" : "#!/bin/sh\nexit 0\n");
if (process.platform !== "win32") {
  chmodSync(path.join(electronRoot, "dist", binName), 0o755);
}
writeFileSync(
  path.join("node_modules", ".package-lock.json"),
  JSON.stringify({ name: lock.name, lockfileVersion: lock.lockfileVersion, requires: lock.requires, packages: hiddenPackages }),
);
`;

test(
  "failing npm ci in staging preserves live node_modules and cleans staging artifacts",
  { skip: skipOnWindows },
  () => {
    withFixture((fixture) => {
      seedCompleteNodeModules(fixture.installRoot, { yamlVersion: "2.8.0" });
      const orphanStaging = path.join(fixture.installRoot, ".harness-npm-staging-99999");
      mkdirSync(orphanStaging, { recursive: true });
      writeFileSync(path.join(orphanStaging, "stale.txt"), "orphan");

      const result = runInstall(fixture, ["--offline", "--force-deps"], { STUB_NPM_CI_FAIL: "1" });
      assert.notEqual(result.status, 0);
      assert.equal(existsSync(orphanStaging), false, "orphan staging dir must be cleaned on startup");
      const leftoverStaging = readdirSync(fixture.installRoot).filter(
        (name) => name.startsWith(".harness-npm-staging-") || name.startsWith("node_modules.old."),
      );
      assert.deepEqual(leftoverStaging, [], "failed install must not leave staging or backup directories behind");

      const yamlPkg = JSON.parse(
        readFileSync(path.join(fixture.installRoot, "node_modules/yaml/package.json"), "utf8"),
      );
      const cittyPkg = JSON.parse(
        readFileSync(path.join(fixture.installRoot, "node_modules/citty/package.json"), "utf8"),
      );
      assert.equal(yamlPkg.version, "2.8.0");
      assert.equal(cittyPkg.name, "citty");
      assert.equal(
        realpathSync(path.join(fixture.installRoot, "node_modules/@harness-anything/cli")),
        realpathSync(path.join(fixture.installRoot, "packages/cli")),
      );
      const pwdLines = readLines(fixture.npmPwdLog);
      assert.equal(pwdLines.length, 1);
      assert.notEqual(path.resolve(pwdLines[0]), realpathSync(fixture.installRoot));
      assert.equal(realpathSync(path.dirname(pwdLines[0])), realpathSync(fixture.installRoot));
      assert.match(path.basename(pwdLines[0]), /^\.harness-npm-staging-/u);
    });
  },
);

test(
  "skips npm ci and restores stamp when stamp is missing but lockfile, key deps, and workspace links match",
  { skip: skipOnWindows },
  () => {
    withFixture((fixture) => {
      seedCompleteNodeModules(fixture.installRoot, { yamlVersion: "2.9.0", includeStamp: false });
      const stampPath = path.join(fixture.installRoot, "node_modules/.harness-install-deps.sha256");
      assert.equal(existsSync(stampPath), false);

      const result = runInstall(fixture, ["--offline"]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(
        readLines(fixture.npmLog).filter((line) => line === "npm ci").length,
        0,
        "matching lockfile and key deps must skip npm ci even without stamp file",
      );
      assert.equal(existsSync(stampPath), true, "missing stamp file must be restored");

      // Negative check: removing a key dependency without the stamp must detect the gap and reinstall.
      rmSync(stampPath, { force: true });
      rmSync(path.join(fixture.installRoot, "node_modules/yaml"), { recursive: true, force: true });
      writeFileSync(fixture.npmLog, "");
      const repaired = runInstall(fixture, ["--offline"]);
      assert.equal(repaired.status, 0, repaired.stderr);
      assert.equal(readLines(fixture.npmLog).filter((line) => line === "npm ci").length, 1);
      assert.equal(existsSync(path.join(fixture.installRoot, "node_modules/yaml/package.json")), true);
    });
  },
);

test(
  "dependency change swaps staged node_modules atomically and keeps relative workspace symlinks working",
  { skip: skipOnWindows },
  async () => {
    await withFixtureAsync(async (fixture) => {
      seedCompleteNodeModules(fixture.installRoot, { yamlVersion: "2.8.0" });
      writeFileSync(
        path.join(fixture.installRoot, "package.json"),
        JSON.stringify({ name: "fixture", private: true, workspaces: ["packages/*"] }) + "\n",
      );
      writeFileSync(
        path.join(fixture.installRoot, "packages/cli/package.json"),
        JSON.stringify({ name: "@harness-anything/cli", version: "0.1.0" }) + "\n",
      );
      writeFileSync(
        path.join(fixture.installRoot, "package-lock.json"),
        JSON.stringify({
          name: "fixture",
          lockfileVersion: 3,
          requires: true,
          packages: {
            "": { name: "fixture", workspaces: ["packages/*"] },
            "packages/cli": { name: "@harness-anything/cli", version: "0.1.0" },
            "node_modules/@harness-anything/cli": { resolved: "packages/cli", link: true },
            "node_modules/yaml": { version: "2.9.0", integrity: "sha512-yaml-290" },
            "node_modules/citty": { version: "0.2.2", integrity: "sha512-citty-022" },
            "node_modules/new-dep": { version: "1.2.3", integrity: "sha512-new-dep" },
          },
        }) + "\n",
      );

      // Force stub npm ci to emit an absolute symlink into staging to prove post-swap link repair normalizes it.
      const result = runInstall(fixture, ["--offline"], { STUB_ABSOLUTE_WS_LINK: "1" });
      assert.equal(result.status, 0, result.stderr);

      const pwdLines = readLines(fixture.npmPwdLog);
      assert.equal(pwdLines.length, 1);
      assert.match(path.basename(pwdLines[0]), /^\.harness-npm-staging-/u);

      const leftover = readdirSync(fixture.installRoot).filter(
        (name) =>
          name.startsWith(".harness-npm-staging-") ||
          name.startsWith(".harness-node_modules-old-") ||
          name.startsWith("node_modules.old."),
      );
      assert.deepEqual(leftover, []);

      const wsLink = path.join(fixture.installRoot, "node_modules/@harness-anything/cli");
      assert.equal(lstatSync(wsLink).isSymbolicLink(), true);
      assert.equal(path.isAbsolute(readlinkSync(wsLink)), false, "workspace link must be relative after swap");
      assert.equal(realpathSync(wsLink), realpathSync(path.join(fixture.installRoot, "packages/cli")));

      // Also verify staged workspace prepare script runs in staging without mutating live packages/.
      writeFileSync(
        path.join(fixture.installRoot, "packages/cli/prepare-probe.mjs"),
        'import { writeFileSync } from "node:fs"; writeFileSync("prepared-in-cwd.txt", process.cwd());\n',
      );
      const rerun = runInstall(fixture, ["--offline", "--force-deps"], { STUB_REQUIRE_PREPARE_PROBE: "1" });
      assert.equal(rerun.status, 0, rerun.stderr);
      assert.equal(existsSync(path.join(fixture.installRoot, "packages/cli/prepared-in-cwd.txt")), false);

      const yamlMod = await import(pathToFileURL(path.join(fixture.installRoot, "node_modules/yaml/index.js")).href);
      const cittyMod = await import(pathToFileURL(path.join(fixture.installRoot, "node_modules/citty/index.js")).href);
      const newDepMod = await import(
        pathToFileURL(path.join(fixture.installRoot, "node_modules/new-dep/index.js")).href
      );
      assert.equal(yamlMod.pkgVersion, "2.9.0");
      assert.equal(cittyMod.pkgName, "citty");
      assert.equal(newDepMod.pkgVersion, "1.2.3");
    });
  },
);

test(
  "installer fails before printing hints when npm link creates no executable CLI entry",
  { skip: skipOnWindows },
  () => {
    withFixture((fixture) => {
      const result = runInstall(fixture, ["--offline"], { STUB_SKIP_LINK: "1" });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /npm link did not create an executable CLI entry/u);
      assert.doesNotMatch(result.stdout, /CLI entry:/u);
    });
  },
);

const argvEntrySource = `import { writeFileSync } from "node:fs";
writeFileSync(process.env.HA_ARGV_CAPTURE, JSON.stringify(process.argv.slice(1)));
process.exit(Number(process.env.HA_STUB_EXIT || "0"));
`;

function buildNpmCmdShimPs1(targetRelativePath) {
  const shTarget = `"$basedir/${targetRelativePath}"`;
  return [
    "#!/usr/bin/env pwsh",
    "$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent",
    "",
    '$exe=""',
    'if ($PSVersionTable.PSVersion -lt "6.0" -or $IsWindows) {',
    "  # Fix case when both the Windows and Linux builds of Node",
    "  # are installed in the same directory",
    '  $exe=".exe"',
    "}",
    "$ret=0",
    'if (Test-Path "$basedir/node$exe") {',
    "  # Support pipeline input",
    "  if ($MyInvocation.ExpectingInput) {",
    `    $input | & "$basedir/node$exe"  ${shTarget} $args`,
    "  } else {",
    `    & "$basedir/node$exe"  ${shTarget} $args`,
    "  }",
    "  $ret=$LASTEXITCODE",
    "} else {",
    "  # Support pipeline input",
    "  if ($MyInvocation.ExpectingInput) {",
    `    $input | & "node$exe"  ${shTarget} $args`,
    "  } else {",
    `    & "node$exe"  ${shTarget} $args`,
    "  }",
    "  $ret=$LASTEXITCODE",
    "}",
    "exit $ret",
    "",
  ].join("\n");
}

const stubNpmLinkHelperSource =
  String.raw`import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const prefix = process.env.STUB_NPM_PREFIX;
const ps1Path = path.join(prefix, "ha.ps1");
const cmdPath = path.join(prefix, "ha.cmd");
const shPath = path.join(prefix, "ha");
const altPs1Path = path.join(prefix, "harness-anything.ps1");
const pkgPrefix = path.resolve(prefix, "node_modules", "@fixture", "cli").toLowerCase() + path.sep;
const standardCmdShimPs1 = __STANDARD_PS1__;

if (process.env.STUB_LINK_FAIL === "1") {
  if (process.env.STUB_LINK_FAIL_PARTIAL_WRITE === "1") {
    mkdirSync(prefix, { recursive: true });
    writeFileSync(ps1Path, "# partial broken npm shim\n", "utf8");
  }
  process.stderr.write("npm error code ELINKFAIL\nnpm error simulated link failure\n");
  process.exit(1);
}

if (process.env.STUB_LINK_SIMULATE_CHANGE === "1") {
  rmSync(ps1Path, { force: true });
} else {
  for (const candidate of [ps1Path, altPs1Path]) {
    if (existsSync(candidate)) {
      const existing = readFileSync(candidate, "utf8");
      const match = existing.match(/"[$]basedir[/]([^"]+?)"\s+[$]args/);
      const resolved = match ? path.resolve(prefix, match[1].replace(/\\/g, "/")).toLowerCase() : "";
      if (!resolved.startsWith(pkgPrefix)) {
        process.stderr.write(
          "npm error code EEXIST\nnpm error path " + candidate + "\nnpm error EEXIST: file already exists\n",
        );
        process.exit(1);
      }
    }
  }
}

mkdirSync(prefix, { recursive: true });
writeFileSync(cmdPath, "@echo off\r\necho fixture ps ha: %*\r\n", "utf8");
writeFileSync(shPath, "#!/bin/sh\necho fixture ps ha\n", "utf8");
if (process.env.STUB_OMIT_PS1_SHIM !== "1") {
  writeFileSync(ps1Path, standardCmdShimPs1, "utf8");
}
writeFileSync(altPs1Path, standardCmdShimPs1, "utf8");
`.replace("__STANDARD_PS1__", () =>
    JSON.stringify(buildNpmCmdShimPs1("node_modules/@fixture/cli/dist/cli/src/index.js")),
  );

function withPowerShellFixture(fn) {
  const root = mkdtempSync(path.join(tmpdir(), "ha-ps-install-source-"));
  try {
    fn(createPowerShellFixture(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function createPowerShellFixture(root) {
  const installRoot = path.join(root, "install");
  const binDir = path.join(root, "bin");
  const npmPrefix = path.join(root, "npm");
  mkdirSync(path.join(installRoot, ".git"), { recursive: true });
  mkdirSync(path.join(installRoot, "packages", "cli", "dist", "cli", "src"), { recursive: true });
  mkdirSync(path.join(installRoot, "scripts"), { recursive: true });
  mkdirSync(binDir, { recursive: true });
  copyFileSync(
    path.join(repoRoot, "scripts", "install-source-dependency-digest.mjs"),
    path.join(installRoot, "scripts", "install-source-dependency-digest.mjs"),
  );
  copyFileSync(
    path.join(repoRoot, "scripts", "install-source-windows-preflight.psm1"),
    path.join(installRoot, "scripts", "install-source-windows-preflight.psm1"),
  );
  copyFileSync(
    path.join(repoRoot, "scripts", "ha-ps-native-bootstrap.mjs"),
    path.join(installRoot, "scripts", "ha-ps-native-bootstrap.mjs"),
  );
  writeFileSync(path.join(installRoot, "package.json"), '{"name":"fixture","private":true}\n');
  writeFileSync(
    path.join(installRoot, "package-lock.json"),
    '{"name":"fixture","lockfileVersion":3,"requires":true,"packages":{}}\n',
  );
  writeFileSync(path.join(installRoot, "packages/cli/package.json"), '{"name":"@fixture/cli","type":"module"}\n');
  writeFileSync(path.join(installRoot, "packages/cli/dist/cli/src/index.js"), argvEntrySource);
  const electronRoot = path.join(installRoot, "node_modules", "electron");
  mkdirSync(path.join(electronRoot, "dist"), { recursive: true });
  writeFileSync(path.join(electronRoot, "package.json"), '{"name":"electron","version":"0.0.0"}\n');
  writeFileSync(path.join(electronRoot, "path.txt"), "electron.exe\n");
  writeFileSync(path.join(electronRoot, "install.js"), "process.exit(0);\n");
  writeFileSync(path.join(electronRoot, "dist", "electron.exe"), "stub");
  writeFileSync(path.join(root, "stub-npm-ci.mjs"), stubNpmCiHelperSource);
  writeFileSync(path.join(root, "stub-npm-link.mjs"), stubNpmLinkHelperSource);
  writeFileSync(path.join(binDir, "git.cmd"), '@echo off\r\nif "%1"=="-C" shift\r\nexit /b 0\r\n');
  writeFileSync(
    path.join(binDir, "npm.cmd"),
    [
      "@echo off",
      'echo npm %*>> "%STUB_NPM_LOG%"',
      'if "%1"=="ci" goto :do_ci',
      'if "%1"=="link" goto :do_link',
      "exit /b 0",
      ":do_ci",
      'node "%STUB_CI_HELPER%"',
      "exit /b %ERRORLEVEL%",
      ":do_link",
      'node "%STUB_LINK_HELPER%"',
      "exit /b %ERRORLEVEL%",
      "",
    ].join("\r\n"),
  );
  return {
    root,
    binDir,
    installRoot,
    npmPrefix,
    npmLog: path.join(root, "npm.log"),
    ciHelper: path.join(root, "stub-npm-ci.mjs"),
    linkHelper: path.join(root, "stub-npm-link.mjs"),
  };
}

function runPowerShellInstall(fixture, args = ["--offline"], env = {}) {
  return spawnSync(powershellShell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", psInstallScript, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${fixture.binDir}${path.delimiter}${process.env.PATH ?? ""}`,
      HARNESS_INSTALL_ROOT: fixture.installRoot,
      HARNESS_NPM_PREFIX: fixture.npmPrefix,
      STUB_NPM_LOG: fixture.npmLog,
      STUB_NPM_PREFIX: fixture.npmPrefix,
      STUB_CI_HELPER: fixture.ciHelper,
      STUB_LINK_HELPER: fixture.linkHelper,
      ...env,
    },
  });
}

function withFixture(fn) {
  const root = mkdtempSync(path.join(tmpdir(), "ha-install-source-"));
  try {
    fn(createFixture(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function withFixtureAsync(fn) {
  const root = mkdtempSync(path.join(tmpdir(), "ha-install-source-"));
  try {
    await fn(createFixture(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function seedCompleteNodeModules(installRoot, options = {}) {
  const yamlVersion = options.yamlVersion ?? "2.9.0";
  const includeStamp = options.includeStamp ?? true;
  writeFileSync(
    path.join(installRoot, "package.json"),
    JSON.stringify({ name: "fixture", private: true, workspaces: ["packages/*"] }) + "\n",
  );
  writeFileSync(
    path.join(installRoot, "packages/cli/package.json"),
    JSON.stringify({ name: "@harness-anything/cli", version: "0.1.0" }) + "\n",
  );
  const packages = {
    "": { name: "fixture", workspaces: ["packages/*"] },
    "packages/cli": { name: "@harness-anything/cli", version: "0.1.0" },
    "node_modules/@harness-anything/cli": { resolved: "packages/cli", link: true },
    "node_modules/yaml": { version: yamlVersion, integrity: `sha512-yaml-${yamlVersion}` },
    "node_modules/citty": { version: "0.2.2", integrity: "sha512-citty-022" },
  };
  writeFileSync(
    path.join(installRoot, "package-lock.json"),
    JSON.stringify({ name: "fixture", lockfileVersion: 3, requires: true, packages }) + "\n",
  );
  const hiddenPackages = { ...packages };
  delete hiddenPackages[""];
  writeFileSync(
    path.join(installRoot, "node_modules/.package-lock.json"),
    JSON.stringify({ name: "fixture", lockfileVersion: 3, requires: true, packages: hiddenPackages }) + "\n",
  );
  for (const [name, version] of [
    ["yaml", yamlVersion],
    ["citty", "0.2.2"],
  ]) {
    const dir = path.join(installRoot, "node_modules", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version, type: "module" }));
    writeFileSync(
      path.join(dir, "index.js"),
      `export const pkgName = ${JSON.stringify(name)};\nexport const pkgVersion = ${JSON.stringify(version)};\n`,
    );
  }
  const wsLink = path.join(installRoot, "node_modules/@harness-anything/cli");
  mkdirSync(path.dirname(wsLink), { recursive: true });
  rmSync(wsLink, { recursive: true, force: true });
  symlinkSync("../../packages/cli", wsLink, "dir");
  if (!includeStamp) {
    rmSync(path.join(installRoot, "node_modules/.harness-install-deps.sha256"), { force: true });
  }
}

function createFixture(root) {
  const installRoot = path.join(root, "install");
  const binDir = path.join(root, "bin");
  const npmPrefix = path.join(root, "npm");
  mkdirSync(path.join(installRoot, ".git"), { recursive: true });
  mkdirSync(path.join(installRoot, "packages", "cli"), { recursive: true });
  mkdirSync(path.join(installRoot, "scripts"), { recursive: true });
  mkdirSync(binDir, { recursive: true });
  copyFileSync(
    path.join(repoRoot, "scripts", "install-source-dependency-digest.mjs"),
    path.join(installRoot, "scripts", "install-source-dependency-digest.mjs"),
  );
  copyFileSync(
    path.join(repoRoot, "scripts", "install-source-windows-preflight.psm1"),
    path.join(installRoot, "scripts", "install-source-windows-preflight.psm1"),
  );
  writeFileSync(path.join(installRoot, "package.json"), '{"name":"fixture","private":true}\n');
  writeFileSync(
    path.join(installRoot, "package-lock.json"),
    '{"name":"fixture","lockfileVersion":3,"requires":true,"packages":{}}\n',
  );
  writeFileSync(path.join(installRoot, "packages/cli/package.json"), '{"name":"@fixture/cli"}\n');
  // The installer downloads Electron through the package's own install.js and then
  // verifies path.txt; model both in the fixture so the test exercises the real
  // installer sequence instead of failing on a missing Electron tree.
  mkdirSync(path.join(installRoot, "node_modules", "typescript", "bin"), { recursive: true });
  writeFileSync(path.join(installRoot, "node_modules", ".package-lock.json"), "{}\n");
  writeFileSync(path.join(installRoot, "node_modules", "typescript", "bin", "tsc"), "");
  const electronRoot = path.join(installRoot, "node_modules", "electron");
  mkdirSync(path.join(electronRoot, "dist"), { recursive: true });
  writeFileSync(path.join(electronRoot, "package.json"), '{"name":"electron","version":"0.0.0"}\n');
  writeFileSync(path.join(electronRoot, "path.txt"), "electron\n");
  writeExecutable(path.join(electronRoot, "install.js"), stubElectronInstallSource);
  writeExecutable(path.join(electronRoot, "dist", "electron"), "#!/bin/sh\nexit 0\n");
  writeFileSync(path.join(root, "stub-npm-ci.mjs"), stubNpmCiHelperSource);
  writeExecutable(path.join(binDir, "git"), gitStub);
  writeExecutable(path.join(binDir, "npm"), npmStub);
  return {
    binDir,
    installRoot,
    npmPrefix,
    ciHelper: path.join(root, "stub-npm-ci.mjs"),
    gitLog: path.join(root, "git.log"),
    npmLog: path.join(root, "npm.log"),
    npmPwdLog: path.join(root, "npm-pwd.log"),
  };
}

function writeExecutable(file, contents) {
  writeFileSync(file, contents);
  chmodSync(file, 0o755);
}

function runInstall(fixture, args, env = {}) {
  return spawnSync("bash", [installScript, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      ELECTRON_MIRROR: "",
      NPM_CONFIG_ELECTRON_MIRROR: "",
      npm_config_electron_mirror: "",
      npm_package_config_electron_mirror: "",
      PATH: `${fixture.binDir}${path.delimiter}${process.env.PATH ?? ""}`,
      HARNESS_INSTALL_ROOT: fixture.installRoot,
      HARNESS_NPM_PREFIX: fixture.npmPrefix,
      STUB_GIT_LOG: fixture.gitLog,
      STUB_NPM_LOG: fixture.npmLog,
      STUB_NPM_PWD_LOG: fixture.npmPwdLog,
      STUB_CI_HELPER: fixture.ciHelper,
      STUB_ELECTRON_INSTALL_SOURCE: stubElectronInstallSource,
      STUB_ELECTRON_LOG: path.join(path.dirname(fixture.gitLog), "electron.log"),
      STUB_NPM_PREFIX: fixture.npmPrefix,
      ...env,
    },
  });
}

function lineWithPrefix(text, prefix) {
  const line = text.split(/\r?\n/u).find((candidate) => candidate.startsWith(prefix));
  assert.ok(line, `missing a line starting with ${JSON.stringify(prefix)}:\n${text}`);
  return line;
}

function readLines(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split(/\r?\n/u)
    .filter((line) => line !== "");
}
