// harness-test-tier: contract
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { daemonProtocolCommands } from "../packages/daemon/src/daemon-host/protocol/daemon-protocol.contract.ts";
import { parseRunnerArgs } from "./node-test-runner-lib.mjs";
import {
  parseToolOptions,
  renderToolHelp,
  runNodeTestsCommand,
  supportedToolCommands,
} from "./tool-command-contract.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");

async function captureCliHelp(argv) {
  const cliModulePath = "../packages/cli/src/index.ts";
  const { main: runCli } = await import(cliModulePath);
  const originalLog = console.log;
  const originalError = console.error;
  const originalStdoutWrite = process.stdout.write.bind(process.stdout);
  const originalStderrWrite = process.stderr.write.bind(process.stderr);
  const chunks = [];
  console.log = (...args) => chunks.push(args.join(" "));
  console.error = (...args) => chunks.push(args.join(" "));
  process.stdout.write = (chunk) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  };
  process.stderr.write = (chunk) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  };
  try {
    const code = await runCli(argv);
    return { code, output: chunks.join("\n") };
  } finally {
    console.log = originalLog;
    console.error = originalError;
    process.stdout.write = originalStdoutWrite;
    process.stderr.write = originalStderrWrite;
  }
}

test("every supported CLI and tool entrypoint exposes non-empty --help", { timeout: 30_000 }, async () => {
  // L2 smoke: verify the real CLI process entrypoint handles --help cleanly.
  assertHelp(["packages/cli/src/index.ts", "--help"], "cli-entrypoint");

  // L1 in-process router: verify all protocol commands render non-empty --help without 100+ cold spawns.
  for (const descriptor of daemonProtocolCommands) {
    const { code, output } = await captureCliHelp([...descriptor.path, "--help"]);
    assert.equal(code, 0, `${descriptor.id}: ${output}`);
    assert.ok(output.trim().length > 0, `${descriptor.id}: help output was empty`);
  }
  for (const descriptor of supportedToolCommands) {
    assertHelp([descriptor.entry, "--help"], descriptor.id);
  }
});

test("sample tool parsers accept every documented flag and reject an undocumented flag", () => {
  assert.equal(parseRunnerArgs(["--tier=integration", "--prefix", "tools", "--slow-limit=3"]).tier, "integration");
  for (const [descriptor, parse, invocations] of [
    [
      runNodeTestsCommand,
      parseRunnerArgs,
      [
        [
          "--tier=integration",
          "--list",
          "--slow-threshold-ms",
          "0",
          "--slow-limit=3",
          "--concurrency",
          "2",
          "--prefix",
          "tools",
          "--shard",
          "1",
          "--coverage",
          "/tmp/integration.lcov",
        ],
        ["--file=tools/run-node-tests.test.mjs"],
      ],
    ],
  ]) {
    const help = renderToolHelp(descriptor);
    for (const option of descriptor.options) assert.match(help, new RegExp(option.name, "u"));
    for (const argv of invocations) assert.doesNotThrow(() => parse(argv));
    assert.deepEqual(
      descriptor.options.map(({ name }) => name).sort(),
      descriptor.options
        .map(({ name }) => name)
        .filter((name) => invocations.some((argv) => argv.some((arg) => arg === name || arg.startsWith(`${name}=`))))
        .sort(),
    );
    assert.throws(() => parse(["--not-documented"]), /--not-documented|Usage:/u);
  }
});

test("shared tool option rejections point to descriptor-derived help", () => {
  for (const descriptor of supportedToolCommands.filter(
    ({ invalidInputShowsHelp }) => invalidInputShowsHelp !== true,
  )) {
    assert.throws(
      () => parseToolOptions(descriptor, ["--policy-conformance-probe"]),
      new RegExp(`Run node ${descriptor.entry.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")} --help\\.`, "u"),
    );
  }
});

function assertHelp(args, id) {
  const result = spawnSync(process.execPath, args, { cwd: repoRoot, encoding: "utf8" });
  assert.equal(result.status, 0, `${id}: ${result.stderr || result.stdout}`);
  assert.ok(`${result.stdout}${result.stderr}`.trim().length > 0, `${id}: help output was empty`);
}
