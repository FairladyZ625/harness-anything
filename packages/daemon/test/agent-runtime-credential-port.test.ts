// harness-test-tier: contract
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import {
  credentialPort,
  isCredentialReferenceText,
  runCredentialCommand,
  type CredentialCommand,
} from "../src/daemon-host/agent-runtime-credential-port.ts";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  openRuntimeInstanceStore,
  type RuntimeInstallationWitness as RuntimeInstallationWitness_2,
} from "../src/daemon-host/agent-runtime-instances.ts";
import type { RuntimeInstallationWitness } from "../src/daemon-host/agent-runtime-instance-types.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { runtimeHttpHeaders } from "../src/daemon-host/agent-runtime-instance-config.ts";

const namespace = "com.harness-anything.runtime-instance";
type Recorded = { command: CredentialCommand; results: string[] };

function recorder(output = "resolved-secret"): {
  recorded: Recorded[];
  run: (command: CredentialCommand) => Promise<string>;
} {
  const recorded: Recorded[] = [];
  return {
    recorded,
    run: async (command) => {
      recorded.push({ command, results: [] });
      return output;
    },
  };
}
function decoded(command: CredentialCommand): string {
  const encoded = command.args.at(-1);
  assert.match(String(encoded), /^[A-Za-z0-9+/=]+$/u);
  return Buffer.from(String(encoded), "base64").toString("utf16le");
}

test("a blocked credential backend does not stop its caller's event loop", async (context) => {
  const run = (_command: CredentialCommand) =>
      runCredentialCommand({
        file: process.execPath,
        args: ["-e", "setTimeout(() => process.stdout.write('resolved-secret'), 200)"],
      }),
    port = credentialPort("darwin", run);
  let heartbeats = 0;
  const heartbeat = setInterval(() => {
    heartbeats += 1;
  }, 5);
  try {
    assert.equal(await port.resolve("credential:v1:codex-review"), "resolved-secret");
  } finally {
    clearInterval(heartbeat);
  }
  context.diagnostic(`event-loop-heartbeats-during-credential-command=${heartbeats}`);
  assert.ok(heartbeats > 0, `expected a responsive event loop, observed ${heartbeats} heartbeats`);
});

test("the async credential runner forwards secret material through stdin", async () => {
  const input = "instance-secret\ninstance-secret\n";
  assert.equal(
    await runCredentialCommand({
      file: process.execPath,
      args: ["-e", "process.stdin.pipe(process.stdout)"],
      stdin: input,
    }),
    input.trimEnd(),
  );
});

test("darwin backend resolves both reference grammars through the macOS keychain", async () => {
  const { recorded, run } = recorder(),
    port = credentialPort("darwin", run);
  assert.equal(await port.resolve("credential:v1:codex-review"), "resolved-secret");
  assert.equal(await port.resolve("keychain:custom-service/custom-account"), "resolved-secret");
  assert.deepEqual(
    recorded.map(({ command }) => command),
    [
      { file: "/usr/bin/security", args: ["find-generic-password", "-w", "-s", namespace, "-a", "codex-review"] },
      {
        file: "/usr/bin/security",
        args: ["find-generic-password", "-w", "-s", "custom-service", "-a", "custom-account"],
      },
    ],
  );
});

test("darwin backend stores secrets over stdin (entry plus retype), never in argv", async () => {
  const { recorded, run } = recorder(),
    port = credentialPort("darwin", run);
  await port.store("credential:v1:claude-review", "instance-secret");
  const command = recorded[0]!.command;
  assert.equal(command.file, "/usr/bin/security");
  assert.deepEqual(command.args, ["add-generic-password", "-U", "-s", namespace, "-a", "claude-review", "-w"]);
  assert.equal(command.stdin, "instance-secret\ninstance-secret\n");
  assert.equal(JSON.stringify(command.args).includes("instance-secret"), false);
});

test("linux backend resolves and stores through the secret service", async () => {
  const { recorded, run } = recorder(),
    port = credentialPort("linux", run);
  assert.equal(await port.resolve("credential:v1:codex-review"), "resolved-secret");
  await port.store("credential:v1:codex-review", "instance-secret");
  assert.deepEqual(
    recorded.map(({ command }) => command),
    [
      { file: "secret-tool", args: ["lookup", "service", namespace, "account", "codex-review"] },
      {
        file: "secret-tool",
        args: [
          "store",
          "--label",
          "harness runtime instance codex-review",
          "service",
          namespace,
          "account",
          "codex-review",
        ],
        stdin: "instance-secret",
      },
    ],
  );
});

test("linux and win32 backends reject legacy keychain references without touching a vault", async () => {
  for (const platform of ["linux", "win32"] as const) {
    const { recorded, run } = recorder(),
      port = credentialPort(platform, run);
    await assert.rejects(port.resolve("keychain:harness/codex-review"), (error: unknown) =>
      codedAs(error, "runtime_credential_unavailable"),
    );
    assert.equal(recorded.length, 0);
  }
});

test("win32 backend reads and writes Windows Credential Manager generic credentials via PowerShell", async () => {
  const { recorded, run } = recorder(),
    port = credentialPort("win32", run);
  assert.equal(await port.resolve("credential:v1:codex-review"), "resolved-secret");
  await port.store("credential:v1:codex-review", "instance-secret");
  for (const { command } of recorded) {
    assert.equal(command.file, "powershell.exe");
    assert.deepEqual(command.args.slice(0, 4), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass"]);
    assert.match(command.args[4], /^-EncodedCommand$/u);
    const script = decoded(command);
    assert.match(script, /HarnessCredential/u);
    assert.doesNotMatch(script, /instance-secret|resolved-secret/u);
  }
  assert.match(decoded(recorded[0]!.command), /CredReadW/u);
  assert.match(decoded(recorded[0]!.command), new RegExp(`${namespace}/codex-review`.replaceAll(".", "\\."), "u"));
  assert.match(decoded(recorded[1]!.command), /CredWriteW/u);
  assert.equal(recorded[1]!.command.stdin, "instance-secret");
});

test("failures surface a fixed coded hint and never the backend stderr or secret", async () => {
  for (const platform of ["darwin", "linux", "win32"] as const) {
    const port = credentialPort(platform, () =>
      runCredentialCommand({
        file: process.execPath,
        args: ["-e", "process.stderr.write('vault-backend-sensitive-output'); process.exit(44)"],
      }),
    );
    await assert.rejects(port.resolve("credential:v1:codex-review"), (error: unknown) => {
      assert.equal(codedAs(error, "runtime_credential_unavailable"), true);
      assert.doesNotMatch((error as Error).message, /vault-backend-sensitive-output|stderr|status/u);
      return true;
    });
    await assert.rejects(port.store("credential:v1:codex-review", "instance-secret"), (error: unknown) =>
      codedAs(error, "runtime_credential_unavailable"),
    );
  }
  const silent = credentialPort("linux", async () => "");
  await assert.rejects(silent.resolve("credential:v1:codex-review"), (error: unknown) =>
    codedAs(error, "runtime_credential_unavailable"),
  );
});

test("unsupported platforms and malformed references fail closed", async () => {
  assert.throws(
    () => credentialPort("freebsd" as NodeJS.Platform, async () => ""),
    (error: unknown) => codedAs(error, "runtime_credential_unavailable"),
  );
  const { recorded, run } = recorder(),
    port = credentialPort("linux", run);
  await assert.rejects(port.store("keychain:harness/codex-review", "instance-secret"), (error: unknown) =>
    codedAs(error, "runtime_credential_unavailable"),
  );
  await assert.rejects(port.store("credential:v1:codex-review", ""), (error: unknown) =>
    codedAs(error, "runtime_credential_unavailable"),
  );
  await assert.rejects(port.resolve("credential:v1:../escape"), (error: unknown) =>
    codedAs(error, "runtime_credential_unavailable"),
  );
  assert.equal(recorded.length, 0);
});

test("issued references use the backend-agnostic grammar", () => {
  const port = credentialPort("darwin", async () => "");
  const reference = port.issue();
  assert.match(reference, /^credential:v1:[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u);
  assert.equal(isCredentialReferenceText(reference), true);
  assert.equal(isCredentialReferenceText(`credential:v1:${"a".repeat(64)}`), true);
  assert.equal(isCredentialReferenceText("credential:v1:-leading-dash"), false);
  assert.equal(isCredentialReferenceText("keychain:harness/codex-review"), true);
  assert.equal(isCredentialReferenceText("keychain:a/b/c"), false);
  assert.equal(isCredentialReferenceText("plaintext-secret"), false);
  assert.notEqual(port.issue(), port.issue());
});

function codedAs(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

describe("agent-runtime-codex-auth-diagnostics", () => {
  // Codex subscription probes stay strictly read-only (`codex login status` + read-only quota
  // routes): a missing/signed-out login reports `runtime_subscription_required`, while a locally
  // ready login NEVER falls through to `codex exec` active inference when read-only quota routes
  // fail or return 401/429.
  test("a codex auth probe stays read-only, maps signed-out status, and never invokes codex exec on quota failure", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-runtime-codex-auth-diagnostics-")),
      home = path.join(parent, "home"),
      userRoot = path.join(parent, "user"),
      authFile = path.join(home, ".codex", "auth.json"),
      execMarker = path.join(parent, "exec-called"),
      fakeToken = "fake-refresh-token-never-echoed";
    try {
      mkdirSync(path.dirname(authFile), { recursive: true });
      const executablePath = writeProviderExecutable(
        path.join(parent, "codex"),
        `const fs = require("node:fs");
  const args = process.argv.slice(2);
  const auth = JSON.parse(fs.readFileSync(${JSON.stringify(authFile)}, "utf8"));
  if (args[0] === "login" && args[1] === "status") {
    if (auth.tokens && auth.tokens.refresh_token) { console.log("Logged in using ChatGPT"); process.exit(0); }
    process.exit(1);
  }
  if (args[0] === "exec") {
    fs.writeFileSync(${JSON.stringify(execMarker)}, "called");
    process.exit(99);
  }
  process.exit(9);
  `,
      );
      let quotaStatus = 401;
      const installation: RuntimeInstallationWitness = {
          installationId: "codex-auth-diagnostics",
          kindId: "codex",
          executablePath,
          version: "0.159.3",
          observedAt: "2026-11-10T00:00:00.000Z",
        },
        store = openRuntimeInstanceStore({
          userRoot,
          env: {
            HOME: home,
            PATH: [path.dirname(executablePath), process.env.PATH].filter(Boolean).join(path.delimiter),
          },
          discover: () => [installation],
          quotaFetch: async () => new Response(JSON.stringify({ error: fakeToken }), { status: quotaStatus }),
        });
      store.create({
        schemaVersion: 2,
        instanceId: "codex-auth-diagnostics",
        name: "Codex auth diagnostics",
        kindId: "codex",
        installationId: installation.installationId,
        providerId: "openai",
        models: ["gpt-5.6-sol"],
        defaultModel: "gpt-5.6-sol",
        enabled: true,
        isolationState: "operator-environment",
        codex: {},
        auth: { mode: "subscription" },
      });

      // Signed-out login status maps to runtime_subscription_required.
      writeFileSync(authFile, JSON.stringify({ tokens: {} }));
      const signedOut = await store.authStatus("codex-auth-diagnostics");
      assert.equal(signedOut.code, "runtime_subscription_required", JSON.stringify(signedOut));

      // When login status is ready and both read-only routes fail (RPC exit 9, OAuth 401/429/503),
      // readiness stays ready, zero codex exec calls run, and tokens never leak.
      for (const status of [401, 429, 503]) {
        quotaStatus = status;
        writeFileSync(
          authFile,
          JSON.stringify({ tokens: { refresh_token: `${fakeToken}:${status}`, access_token: `${fakeToken}-access` } }),
        );
        const readiness = await store.authStatus("codex-auth-diagnostics");
        assert.deepEqual(readiness, { status: "ready", code: null, hint: null, basis: "metadata" });
        assert.doesNotMatch(
          JSON.stringify(readiness),
          new RegExp(fakeToken, "u"),
          "a credential value must never be echoed",
        );
      }
      assert.throws(() => readFileSync(execMarker, "utf8"), /ENOENT/u);
    } finally {
      removeTempRepository(parent);
    }
  });
});

describe("agent-runtime-sub2api", () => {
  const observed: RuntimeInstallationWitness_2 = {
    installationId: "codex-installation-test",
    kindId: "codex",
    executablePath: "/opt/runtime-test/codex",
    version: "0.146.1",
    observedAt: "2026-08-15T00:00:00.000Z",
  };

  test("Codex private HTTP API-key launch writes the credential only to its contracted header", async () => {
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-runtime-secret-header-"));
    try {
      const store = openRuntimeInstanceStore({
        userRoot,
        discover: () => [observed],
        resolveCredential: () => "instance-secret",
      });
      store.create({
        schemaVersion: 2,
        instanceId: "codex-sub2api",
        name: "Codex sub2api",
        kindId: "codex",
        installationId: observed.installationId,
        providerId: "sub2api",
        models: ["gpt-5.6-sol"],
        defaultModel: "gpt-5.6-sol",
        enabled: true,
        permissionMode: "read-only",
        isolationState: "enforced",
        codex: {
          baseUrl: "http://192.168.1.20:8080/v1",
          allowInsecureHttp: true,
          wireApi: "responses",
          credentialHeader: "x-api-key",
        },
        auth: { mode: "api-key", credentialRef: "credential:v1:codex-sub2api" },
      });
      const launch = await store.prepareLaunch("codex-sub2api", { cwd: "/workspace/repo", prompt: "Inspect" });
      const configText = readFileSync(path.join(launch.env.CODEX_HOME!, "config.toml"), "utf8");
      assert.match(configText, /http_headers = \{ "x-api-key" = "instance-secret" \}/u);
      assert.match(configText, /requires_openai_auth = false/u);
      assert.doesNotMatch(configText, /experimental_bearer_token/u);
      assert.doesNotMatch(JSON.stringify(launch), /instance-secret/u);
    } finally {
      removeTempRepository(userRoot);
    }
  });

  test("Codex private HTTP and credential-header configuration preserves its trust boundaries", () => {
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-runtime-private-http-"));
    try {
      const store = openRuntimeInstanceStore({ userRoot, discover: () => [observed] });
      const common = {
        schemaVersion: 2 as const,
        name: "Codex private",
        kindId: "codex",
        installationId: observed.installationId,
        providerId: "sub2api",
        models: ["gpt-5.6-sol"],
        defaultModel: "gpt-5.6-sol",
        enabled: true,
        isolationState: "enforced" as const,
        auth: { mode: "api-key" as const, credentialRef: "credential:v1:codex-private" },
      };
      assert.throws(
        () => store.create({ ...common, instanceId: "without-flag", codex: { baseUrl: "http://10.0.0.2/v1" } }),
        (error: unknown) => codedAs(error, "invalid_base_url"),
      );
      assert.throws(
        () =>
          store.create({
            ...common,
            instanceId: "public-http",
            codex: { baseUrl: "http://8.8.8.8/v1", allowInsecureHttp: true },
          }),
        (error: unknown) => codedAs(error, "invalid_base_url"),
      );
      assert.throws(
        () =>
          store.create({
            ...common,
            instanceId: "header-collision",
            codex: { httpHeaders: { "X-Custom": "static" }, credentialHeader: "x-custom" },
          }),
        (error: unknown) => codedAs(error, "invalid_runtime_credential_header"),
      );
      assert.deepEqual(runtimeHttpHeaders({ "X-Custom": "static" }), { "X-Custom": "static" });
      // Header values are strings by definition, so a token-named header is always a credential
      // transport; the dispatch scrubber's value-type line cannot apply on this surface.
      for (const name of ["token", "x-access-token", "x-id-token"])
        assert.throws(
          () => runtimeHttpHeaders({ [name]: "opaque" }),
          (error: unknown) => codedAs(error, "invalid_runtime_http_headers"),
        );
      assert.throws(
        () => runtimeHttpHeaders({ "X-Custom": "first", "x-custom": "second" }),
        (error: unknown) => codedAs(error, "invalid_runtime_http_headers"),
      );
    } finally {
      removeTempRepository(userRoot);
    }
  });

  function codedAs(error: unknown, code: string): boolean {
    return error instanceof Error && "code" in error && error.code === code;
  }
});
