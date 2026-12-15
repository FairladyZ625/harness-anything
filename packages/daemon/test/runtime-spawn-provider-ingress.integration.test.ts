// harness-test-tier: integration
import { waitForArrival, watchDirectoryArrival, watchFileArrival } from "../../../tools/fixtures/event-arrival.ts";
import { signInPolicyTestUser } from "./keycloak-policy.fixtures.ts";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { makeTaskEventReader } from "@harness-anything/storage";
import { consumeKnownError } from "@harness-anything/kernel";
import { localUserDaemonEndpoint } from "../src/daemon-host/client/local-daemon-target.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { appendRuntimeWorkerRecord, readDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import type { DaemonLifecycleEntry } from "../src/daemon-host/lifecycle-log.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { createUnixSocketTransportServer } from "../src/daemon-host/transport/unix-socket.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { fixtureRuntimeProcess } from "./fixtures/runtime-process.ts";
import { registerBootstrappedDaemonRepo as registerDaemonRepo } from "./repo-settings.fixture.ts";
import {
  initIngressRepo,
  rpc,
  rpcAttach,
  writeProviderStub,
  installationFixture,
  spawnCli,
} from "./fixtures/runtime-ingress.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

test(
  "daemon ingress persists scrubbed provider JSONL while returning canonical results for both runtime kinds",
  { timeout: 300_000 },
  async (t) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-runtime-provider-events-")),
      root = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      repoId = "runtime-provider-events",
      uid = process.getuid?.() ?? 0;
    initIngressRepo(root, uid);
    signInPolicyTestUser(userRoot, "owner", [repoId], "admin");
    registerDaemonRepo({
      canonicalRoot: root,
      repoId,
      userRoot,
      createConvenienceLinks: false,
    });
    const claudeReleaseFile = path.join(parent, "claude-release");
    const installations = (["claude", "codex"] as const).map((kindId) => {
        const executablePath =
          kindId === "claude"
            ? writeProviderExecutable(
                path.join(parent, "claude-stub.mjs"),
                `import fs from "node:fs";
const auth = process.argv[2] === "auth" || process.argv[2] === "login";
if (auth) process.exit(0);
if (!(process.argv.includes("--output-format") && process.argv.includes("stream-json") && process.argv.includes("--verbose"))) process.exit(9);
const prompt = fs.readFileSync(0, "utf8");
if (prompt === "permission-denied") {
  process.stdout.write([
    JSON.stringify({ type: "system", subtype: "init", session_id: "claude-provider-session" }),
    JSON.stringify({ type: "assistant", session_id: "claude-provider-session", message: { content: [{ type: "tool_use", id: "denied-write", name: "Write", input: { file_path: "/tmp/outside", content: "denied" } }] } }),
    JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "claude-provider-session", result: "write denied", permission_denials: [{ tool_name: "Write", tool_use_id: "denied-write" }] }),
  ].join("\\n") + "\\n");
} else {
  const emit = (line) => console.log(JSON.stringify(line));
  emit({ type: "system", subtype: "init", session_id: "claude-provider-session" });
  emit({
    type: "assistant",
    session_id: "claude-provider-session",
    message: {
      content: [
        { type: "text", text: "claude live content" },
        { type: "tool_use", id: "write-1", name: "Write", input: { file_path: "result.txt", content: "written" } },
      ],
    },
  });
  const finish = () => {
    if (!fs.existsSync(${JSON.stringify(claudeReleaseFile)})) return;
    watcher.close();
    emit({
      type: "user",
      session_id: "claude-provider-session",
      tool_use_result: { type: "create", filePath: "result.txt" },
      message: { content: [{ type: "tool_result", tool_use_id: "write-1", content: "created" }] },
    });
    emit({
      type: "result",
      subtype: "success",
      is_error: false,
      session_id: "claude-provider-session",
      result: "claude final result",
      permission_denials: [],
    });
  };
  const watcher = fs.watch(${JSON.stringify(parent)}, finish);
  finish();
}
`,
              )
            : writeProviderStub(path.join(parent, `${kindId}-stub.mjs`), kindId, undefined, 1);
        return {
          installationId: `installation-${kindId}`,
          kindId,
          executablePath,
          version: kindId === "claude" ? "2.1.305 (Claude Code)" : "1.0.0",
          observedAt: "2026-08-19T00:00:00.000Z",
        } as const;
      }),
      codexReadOnlyInstallation = {
        ...installations.find((installation) => installation.kindId === "codex")!,
        installationId: "installation-codex-read-only",
      };
    const auth = {
        transportKind: "unix-socket",
        unixSocketOwnerBoundary: {
          ownerUid: uid,
          source: "unix-socket-filesystem-owner-boundary",
        },
      } as const,
      host = await openDaemonHost({
        daemonId: "runtime-provider-events",
        userRoot,
        runtimeDiscover: () => [...installations, codexReadOnlyInstallation],
      });
    await host.attachmentsSettled();
    try {
      for (const kindId of ["claude", "codex"] as const)
        await host.runtimeInstance(
          "daemon.runtimeInstance.create",
          {
            instanceId: `${kindId}-provider`,
            name: `${kindId} provider`,
            kindId,
            installationId: `installation-${kindId}`,
            providerId: kindId === "claude" ? "anthropic" : "openai",
            models: [`${kindId}-model`],
            authMode: "subscription",
          },
          auth,
        );
      await host.runtimeInstance(
        "daemon.runtimeInstance.create",
        {
          instanceId: "codex-read-only",
          name: "codex read only",
          kindId: "codex",
          installationId: codexReadOnlyInstallation.installationId,
          providerId: "openai",
          models: ["codex-model"],
          permissionMode: "read-only",
          authMode: "subscription",
        },
        auth,
      );
      for (const kindId of ["claude", "codex"] as const)
        await t.test(kindId, async () => {
          const receipt = await rpc(host, auth, "repo.agentRuntime.spawn", {
            repo: { repoId },
            payload: {
              runtimeInstanceId: `${kindId}-provider`,
              cwd: { scope: "repo-root" },
              prompt: `Run ${kindId}`,
              taskId: null,
              dispatchKey: `${kindId}-provider-events`,
            },
          });
          assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
          // Keep Claude active while its first message is already buffered so it covers the attach
          // response's replay path; Codex continues to cover live notifications after attachment.
          if (kindId === "claude") {
            await waitForArrival(async () => {
              const stream = readDispatchStream(root, receipt.dispatchId);
              return stream?.records.some(
                (record) => record.kind === "provider_event" && record.event?.type === "assistant",
              )
                ? true
                : null;
            }, watchDirectoryArrival(parent));
          }
          const frames: Record<string, unknown>[] = [],
            attached = await rpcAttach(host, auth, repoId, String(receipt.runtimeSessionId), frames);
          if (kindId === "claude") writeFileSync(claudeReleaseFile, "release\n");
          try {
            await waitForArrival(
              async () =>
                (await (async () =>
                  frames.some(
                    (frame) =>
                      frame.type === "activity" &&
                      frame.activity === "message" &&
                      frame.content === `${kindId} live content`,
                  ))())
                  ? true
                  : null,
              watchDirectoryArrival(parent),
            );
            const read = await waitForArrival(async () => {
              const value = await rpc(host, auth, "repo.agentRuntime.sessions.read", {
                repo: { repoId },
                payload: { runtimeSessionId: receipt.runtimeSessionId },
              });
              return value.result ? value : null;
            }, watchDirectoryArrival(parent));
            assert.equal((read.session as Record<string, unknown>).providerSessionId, `${kindId}-provider-session`);
            assert.deepEqual((read.session as { activity: unknown }).activity, {
              lastObservedAt: (read.session as { activity: { lastObservedAt: string } }).activity.lastObservedAt,
              outcome: "succeeded",
              exitCode: 0,
              resultRef: (read.result as Record<string, unknown>).ref,
              missingEvidence: null,
            });
            assert.deepEqual(read.result, {
              ref: (read.result as Record<string, unknown>).ref,
              text: `${kindId} final result`,
            });
            assert.match(
              String((read.result as Record<string, unknown>).ref),
              /^artifact:runtime-result\/sha256\/[0-9a-f]{64}$/u,
            );
            const stream = await waitForArrival(() => {
              const value = readDispatchStream(root, receipt.dispatchId);
              return value ? value.records.map((record) => JSON.stringify(record)).join("\n") : null;
            }, watchDirectoryArrival(parent));
            assert.match(stream, /"kind":"provider_event"/u);
            if (kindId === "codex") {
              assert.doesNotMatch(
                stream,
                /credentialRef|executablePath|apiToken|sk-provider-secret|\/provider\/private/u,
              );
            }
            // A readable local terminal result does not imply canonical publication has finished.
            const outcome = await waitForArrival(
              () =>
                makeTaskEventReader({ repoId, rootDir: root })
                  .read()
                  .events.find(
                    (event) =>
                      event.type === "runtime_session_outcome_observed" &&
                      event.payload.runtimeSessionId === receipt.runtimeSessionId,
                  ) ?? null,
              watchDirectoryArrival(parent),
            );
            assert.equal(outcome?.type, "runtime_session_outcome_observed");
            if (outcome?.type === "runtime_session_outcome_observed") {
              assert.equal(outcome.payload.outcome, "succeeded");
              assert.equal(outcome.payload.exitCode, 0);
              assert.equal(
                Buffer.from(
                  makeTaskEventReader({ repoId, rootDir: root }).readContentBlob(outcome.payload.result!.sha256)!,
                ).toString("utf8"),
                `${kindId} final result`,
              );
            }
          } finally {
            attached.close();
          }
        });
      const readOnly = await rpc(host, auth, "repo.agentRuntime.spawn", {
        repo: { repoId },
        payload: {
          runtimeInstanceId: "codex-read-only",
          agentId: "ask-agent",
          model: "codex-model",
          cwd: { scope: "repo-root" },
          prompt: "read-only",
          taskId: null,
          dispatchKey: "codex-read-only",
        },
      });
      assert.equal(readOnly.outcome, "applied", JSON.stringify(readOnly));
      const readOnlyRead = await waitForArrival(async () => {
        const value = await rpc(host, auth, "repo.agentRuntime.sessions.read", {
          repo: { repoId },
          payload: { runtimeSessionId: readOnly.runtimeSessionId },
        });
        // A read racing the writer's projection catch-up can observe the session before it is
        // projected (runtime_session_not_found), which returns a receipt with no `session` at
        // all -- keep polling rather than crashing on that transient shape.
        return (value.session as { activity?: { outcome: unknown } } | undefined)?.activity?.outcome ? value : null;
      }, watchDirectoryArrival(parent));
      assert.deepEqual(
        (
          readOnlyRead.session as {
            activity: { outcome: unknown; exitCode: unknown };
          }
        ).activity && {
          outcome: (readOnlyRead.session as { activity: { outcome: unknown } }).activity.outcome,
          exitCode: (readOnlyRead.session as { activity: { exitCode: unknown } }).activity.exitCode,
        },
        { outcome: "succeeded", exitCode: 0 },
      );
      const noAction = await rpc(host, auth, "repo.agentRuntime.spawn", {
          repo: { repoId },
          payload: {
            runtimeInstanceId: "codex-provider",
            cwd: { scope: "repo-root" },
            prompt: "no-action",
            taskId: null,
            dispatchKey: "codex-no-action",
          },
        }),
        noActionRead = await waitForArrival(async () => {
          const value = await rpc(host, auth, "repo.agentRuntime.sessions.read", {
            repo: { repoId },
            payload: { runtimeSessionId: noAction.runtimeSessionId },
          });
          // A read racing the writer's projection catch-up can observe the session before it is
          // projected (runtime_session_not_found), which returns a receipt with no `session` at
          // all -- keep polling rather than crashing on that transient shape.
          return (value.session as { activity?: { outcome: unknown } } | undefined)?.activity?.outcome ? value : null;
        }, watchDirectoryArrival(parent));
      assert.deepEqual(
        (
          noActionRead.session as {
            activity: { outcome: unknown; exitCode: unknown };
          }
        ).activity && {
          outcome: (noActionRead.session as { activity: { outcome: unknown } }).activity.outcome,
          exitCode: (noActionRead.session as { activity: { exitCode: unknown } }).activity.exitCode,
        },
        { outcome: "succeeded", exitCode: 0 },
      );
      const noWrite = await rpc(host, auth, "repo.agentRuntime.spawn", {
          repo: { repoId },
          payload: {
            runtimeInstanceId: "codex-provider",
            cwd: { scope: "repo-root" },
            prompt: "no-write",
            taskId: null,
            dispatchKey: "codex-no-write",
          },
        }),
        noWriteRead = await waitForArrival(async () => {
          const value = await rpc(host, auth, "repo.agentRuntime.sessions.read", {
            repo: { repoId },
            payload: { runtimeSessionId: noWrite.runtimeSessionId },
          });
          // A read racing the writer's projection catch-up can observe the session before it is
          // projected (runtime_session_not_found), which returns a receipt with no `session` at
          // all -- keep polling rather than crashing on that transient shape.
          return (value.session as { activity?: { outcome: unknown } } | undefined)?.activity?.outcome ? value : null;
        }, watchDirectoryArrival(parent));
      assert.deepEqual(
        (
          noWriteRead.session as {
            activity: { outcome: unknown; exitCode: unknown };
          }
        ).activity && {
          outcome: (noWriteRead.session as { activity: { outcome: unknown } }).activity.outcome,
          exitCode: (noWriteRead.session as { activity: { exitCode: unknown } }).activity.exitCode,
        },
        { outcome: "succeeded", exitCode: 0 },
      );
      const denied = await rpc(host, auth, "repo.agentRuntime.spawn", {
          repo: { repoId },
          payload: {
            runtimeInstanceId: "claude-provider",
            cwd: { scope: "repo-root" },
            prompt: "permission-denied",
            taskId: null,
            dispatchKey: "claude-permission-denied",
          },
        }),
        deniedRead = await waitForArrival(async () => {
          const value = await rpc(host, auth, "repo.agentRuntime.sessions.read", {
            repo: { repoId },
            payload: { runtimeSessionId: denied.runtimeSessionId },
          });
          // A read racing the writer's projection catch-up can observe the session before it is
          // projected (runtime_session_not_found), which returns a receipt with no `session` at
          // all -- keep polling rather than crashing on that transient shape.
          return (value.session as { activity?: { outcome: unknown } } | undefined)?.activity?.outcome ? value : null;
        }, watchDirectoryArrival(parent));
      // Permission denials prevent a successful delivery witness. A final message and normal exit
      // still produce a named failed turn instead of treating exit 0 as a delivery receipt.
      assert.deepEqual(
        (
          deniedRead.session as {
            activity: { outcome: unknown; exitCode: unknown };
          }
        ).activity && {
          outcome: (deniedRead.session as { activity: { outcome: unknown } }).activity.outcome,
          exitCode: (deniedRead.session as { activity: { exitCode: unknown } }).activity.exitCode,
        },
        { outcome: "failed", exitCode: 0 },
      );
      const empty = await rpc(host, auth, "repo.agentRuntime.spawn", {
        repo: { repoId },
        payload: {
          runtimeInstanceId: "codex-provider",
          cwd: { scope: "repo-root" },
          prompt: "failure:empty",
          taskId: null,
          dispatchKey: "codex-empty-failure",
        },
      });
      const emptyRead = await waitForArrival(async () => {
        const value = await rpc(host, auth, "repo.agentRuntime.sessions.read", {
          repo: { repoId },
          payload: { runtimeSessionId: empty.runtimeSessionId },
        });
        // See the comment above the first occurrence of this guard: a read racing the writer's
        // projection catch-up can return a receipt with no `session` yet.
        return (value.session as { activity?: { outcome: unknown } } | undefined)?.activity?.outcome ? value : null;
      }, watchDirectoryArrival(parent));
      assert.deepEqual(
        (
          emptyRead.session as {
            activity: { outcome: unknown; exitCode: unknown };
          }
        ).activity && {
          outcome: (emptyRead.session as { activity: { outcome: unknown } }).activity.outcome,
          exitCode: (emptyRead.session as { activity: { exitCode: unknown } }).activity.exitCode,
        },
        { outcome: "failed", exitCode: 1 },
      );
      assert.match(
        String((emptyRead.result as Record<string, unknown>).text),
        /^Provider exited with code 1 and produced no output\./u,
      );
      const secret = "sk-runtime-secret-1234567890",
        stderrFailure = await rpc(host, auth, "repo.agentRuntime.spawn", {
          repo: { repoId },
          payload: {
            runtimeInstanceId: "codex-provider",
            cwd: { scope: "repo-root" },
            prompt: "failure:secret",
            taskId: null,
            dispatchKey: "codex-stderr-failure",
          },
        });
      const stderrRead = await waitForArrival(async () => {
        const value = await rpc(host, auth, "repo.agentRuntime.sessions.read", {
          repo: { repoId },
          payload: { runtimeSessionId: stderrFailure.runtimeSessionId },
        });
        // See the comment above the first occurrence of this guard: a read racing the writer's
        // projection catch-up can return a receipt with no `session` yet.
        return (value.session as { activity?: { outcome: unknown } } | undefined)?.activity?.outcome ? value : null;
      }, watchDirectoryArrival(parent));
      assert.match(
        String((stderrRead.result as Record<string, unknown>).text),
        /Provider exited with code 1.*OPENAI_API_KEY=\[REDACTED\]/u,
      );
      assert.doesNotMatch(JSON.stringify(stderrRead), new RegExp(secret, "u"));
      assert.doesNotMatch(JSON.stringify(readDispatchStream(root, stderrFailure.dispatchId)), new RegExp(secret, "u"));
      const structured = await rpc(host, auth, "repo.agentRuntime.spawn", {
        repo: { repoId },
        payload: {
          runtimeInstanceId: "codex-provider",
          cwd: { scope: "repo-root" },
          prompt: "failure:structured",
          taskId: null,
          dispatchKey: "codex-structured-failure",
        },
      });
      const structuredRead = await waitForArrival(async () => {
        const value = await rpc(host, auth, "repo.agentRuntime.sessions.read", {
          repo: { repoId },
          payload: { runtimeSessionId: structured.runtimeSessionId },
        });
        // See the comment above the first occurrence of this guard: a read racing the writer's
        // projection catch-up can return a receipt with no `session` yet.
        return (value.session as { activity?: { outcome: unknown } } | undefined)?.activity?.outcome ? value : null;
      }, watchDirectoryArrival(parent));
      assert.match(String((structuredRead.result as Record<string, unknown>).text), /structured provider failure/u);
      assert.doesNotMatch(JSON.stringify(structuredRead), new RegExp(secret, "u"));
    } finally {
      await host.close();
      removeTempRepository(parent);
    }
  },
);

test("daemon ingress resumes the same provider session for Claude and Codex", { timeout: 300_000 }, async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-runtime-resume-")),
    root = path.join(parent, "repo"),
    userRoot = path.join(parent, "user"),
    repoId = "runtime-resume",
    uid = process.getuid?.() ?? 0;
  initIngressRepo(root, uid);
  signInPolicyTestUser(userRoot, "owner", [repoId], "admin");
  registerDaemonRepo({
    canonicalRoot: root,
    repoId,
    userRoot,
    createConvenienceLinks: false,
  });
  const launches: {
      readonly kindId: string;
      readonly args: readonly string[];
    }[] = [],
    installations = (["claude", "codex"] as const).map((kindId) => {
      const executablePath = writeProviderStub(path.join(parent, `${kindId}-resume-stub.mjs`), kindId);
      return {
        installationId: `installation-${kindId}`,
        kindId,
        executablePath,
        version: kindId === "claude" ? "2.1.305 (Claude Code)" : "1.0.0",
        observedAt: "2026-08-19T00:00:00.000Z",
      } as const;
    });
  const auth = {
      transportKind: "unix-socket",
      unixSocketOwnerBoundary: {
        ownerUid: uid,
        source: "unix-socket-filesystem-owner-boundary",
      },
    } as const,
    host = await openDaemonHost({
      daemonId: "runtime-resume",
      userRoot,
      runtimeDiscover: () => installations,
      runtimeLaunch: (prepared, persistence) => {
        const kindId = prepared.definition.kindId,
          resumed = prepared.args.includes("--resume") || prepared.args.includes("resume"),
          providerSessionId = kindId === "claude" ? "claude-resume-session" : "codex-resume-session";
        launches.push({ kindId, args: prepared.args });
        const output =
          kindId === "claude"
            ? [
                {
                  type: "system",
                  subtype: "init",
                  session_id: providerSessionId,
                },
                {
                  type: "assistant",
                  session_id: providerSessionId,
                  message: {
                    content: [
                      {
                        type: "text",
                        text: resumed ? "claude second turn" : "claude first turn",
                      },
                    ],
                  },
                },
                {
                  type: "result",
                  subtype: "success",
                  is_error: false,
                  session_id: providerSessionId,
                  result: resumed ? "claude second result" : "claude first result",
                },
              ]
            : [
                { type: "thread.started", thread_id: providerSessionId },
                {
                  type: "item.completed",
                  item: {
                    id: "resume-item",
                    type: "agent_message",
                    text: resumed ? "codex second turn" : "codex first turn",
                  },
                },
                {
                  type: "turn.completed",
                  usage: { input_tokens: 1, output_tokens: 1 },
                },
              ];
        return {
          ...fixtureRuntimeProcess(t, persistence),
          onOutput: (listener) => {
            queueMicrotask(() => output.forEach((frame) => listener(`${JSON.stringify(frame)}\n`)));
          },
          onErrorOutput: () => undefined,
          onExit: (listener) => {
            queueMicrotask(() => listener(0));
          },
        };
      },
    });
  const definitions = {
    claude: {
      instanceId: "claude-resume",
      name: "claude resume",
      kindId: "claude",
      installationId: "installation-claude",
      providerId: "anthropic",
      models: ["claude-model"],
      authMode: "subscription",
    },
    codex: {
      instanceId: "codex-resume",
      name: "codex resume",
      kindId: "codex",
      installationId: "installation-codex",
      providerId: "openai",
      models: ["codex-model"],
      authMode: "subscription",
    },
  } as const;
  try {
    await host.attachmentsSettled();
    for (const definition of Object.values(definitions))
      await host.runtimeInstance("daemon.runtimeInstance.create", definition, auth);
    for (const kindId of ["claude", "codex"] as const)
      await t.test(kindId, async () => {
        const definition = definitions[kindId];
        const first = await rpc(host, auth, "repo.agentRuntime.spawn", {
          repo: { repoId },
          payload: {
            runtimeInstanceId: definition.instanceId,
            cwd: { scope: "repo-root" },
            prompt: "First turn",
            taskId: null,
            dispatchKey: `${kindId}-resume-first`,
          },
        });
        assert.equal(first.outcome, "applied", JSON.stringify(first));
        await waitForArrival(
          async () =>
            (await (async () =>
              makeTaskEventReader({ repoId, rootDir: root })
                .read()
                .events.some(
                  (event) =>
                    event.type === "runtime_session_outcome_observed" &&
                    event.payload.runtimeSessionId === first.runtimeSessionId,
                ))())
              ? true
              : null,
          watchDirectoryArrival(parent),
        );
        const providerSessionId = kindId === "claude" ? "claude-resume-session" : "codex-resume-session",
          second = await rpc(host, auth, "repo.agentRuntime.spawn", {
            repo: { repoId },
            payload: {
              runtimeInstanceId: definition.instanceId,
              cwd: { scope: "repo-root" },
              prompt: "Second turn",
              providerSessionId,
              taskId: null,
              dispatchKey: `${kindId}-resume-second`,
            },
          });
        await waitForArrival(
          async () =>
            (await (async () =>
              makeTaskEventReader({ repoId, rootDir: root })
                .read()
                .events.some(
                  (event) =>
                    event.type === "runtime_session_outcome_observed" &&
                    event.payload.runtimeSessionId === second.runtimeSessionId,
                ))())
              ? true
              : null,
          watchDirectoryArrival(parent),
        );
        const read = await waitForArrival(async () => {
          const value = await rpc(host, auth, "repo.agentRuntime.sessions.read", {
            repo: { repoId },
            payload: { runtimeSessionId: second.runtimeSessionId },
          });
          return value.result ? value : null;
        }, watchDirectoryArrival(parent));
        assert.equal((read.session as Record<string, unknown>).providerSessionId, providerSessionId);
        assert.equal(
          (read.result as Record<string, unknown>).text,
          kindId === "claude" ? "claude second result" : "codex second turn",
        );
        const secondLaunch = launches.findLast((launch) => launch.kindId === kindId)!;
        if (kindId === "claude") assert.deepEqual(secondLaunch.args.slice(-2), ["--resume", providerSessionId]);
        else {
          assert.deepEqual(secondLaunch.args.slice(0, 2), ["exec", "resume"]);
          assert.equal(secondLaunch.args.at(-2), providerSessionId);
        }
      });
  } finally {
    await host.close();
    removeTempRepository(parent);
  }
});

test(
  "daemon ingress cancellation is explicit and idempotent for an active runtime",
  { timeout: 300_000 },
  async (t) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-runtime-cancel-")),
      root = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      executablePath = path.join(parent, "cancel-stub.mjs"),
      repoId = "runtime-cancel",
      uid = process.getuid?.() ?? 0,
      lifecycle: DaemonLifecycleEntry[] = [];
    initIngressRepo(root, uid);
    signInPolicyTestUser(userRoot, "owner", [repoId], "admin");
    registerDaemonRepo({
      canonicalRoot: root,
      repoId,
      userRoot,
      createConvenienceLinks: false,
    });
    const installation = installationFixture("codex", writeProviderStub(executablePath, "codex"));
    const auth = {
        transportKind: "unix-socket",
        unixSocketOwnerBoundary: {
          ownerUid: uid,
          source: "unix-socket-filesystem-owner-boundary",
        },
      } as const,
      host = await openDaemonHost({
        daemonId: "runtime-cancel",
        userRoot,
        runtimeDiscover: () => [installation],
        runtimeLaunch: (_prepared, persistence) => ({
          ...fixtureRuntimeProcess(t, persistence),
          onOutput: () => undefined,
          onErrorOutput: () => undefined,
          onExit: () => undefined,
        }),
        recordLifecycle: (entry) => lifecycle.push(entry),
      });
    try {
      await host.attachmentsSettled();
      const definition = {
        instanceId: "codex-cancel",
        name: "codex cancel",
        kindId: "codex" as const,
        installationId: installation.installationId,
        providerId: "openai",
        models: ["codex-model"],
        authMode: "subscription" as const,
      };
      await host.runtimeInstance("daemon.runtimeInstance.create", definition, auth);
      const spawned = await rpc(host, auth, "repo.agentRuntime.spawn", {
        repo: { repoId },
        payload: {
          runtimeInstanceId: definition.instanceId,
          cwd: { scope: "repo-root" },
          prompt: "Keep running",
          taskId: null,
          dispatchKey: "cancel-active",
        },
      });
      assert.equal(spawned.outcome, "applied", JSON.stringify(spawned));
      // The injected launcher must supply the durable process witness that the native launcher records.
      const processId = lifecycle.find((entry) => entry.event === "runtime_spawn")?.pid;
      assert.equal(typeof processId, "number");
      appendRuntimeWorkerRecord(root, String(spawned.dispatchId), { kind: "process_started", pid: processId! });
      const frames: Record<string, unknown>[] = [],
        attached = await rpcAttach(host, auth, repoId, String(spawned.runtimeSessionId), frames);
      try {
        const cancelled = await rpc(host, auth, "repo.agentRuntime.cancel", {
          repo: { repoId },
          payload: { runtimeSessionId: spawned.runtimeSessionId },
        });
        assert.equal(cancelled.outcome, "applied");
        assert.equal(cancelled.command, "runtime-cancel");
        const read = await waitForArrival(async () => {
          const value = await rpc(host, auth, "repo.agentRuntime.sessions.read", {
            repo: { repoId },
            payload: { runtimeSessionId: spawned.runtimeSessionId },
          });
          // See the comment above the `.activity` polling guards: a read racing the writer's
          // projection catch-up can return a receipt with no `session` yet.
          return (value.session as Record<string, unknown> | undefined)?.liveness === "exited" ? value : null;
        }, watchDirectoryArrival(parent));
        assert.equal(
          (read.session as Record<string, unknown>).activity &&
            ((read.session as Record<string, unknown>).activity as Record<string, unknown>).outcome,
          "cancelled",
        );
        assert.deepEqual(((read.session as Record<string, unknown>).activity as Record<string, unknown>).cancelledBy, {
          principal: { personId: "owner" },
          executor: null,
        });
        assert.equal(lifecycle.find((entry) => entry.event === "runtime_exit")?.reason, "Worker stop was requested.");
        await waitForArrival(
          async () =>
            (await (() => frames.some((frame) => frame.type === "exit" && frame.outcome === "cancelled"))())
              ? true
              : null,
          watchDirectoryArrival(parent),
        );
        const events = makeTaskEventReader({ repoId, rootDir: root })
          .read()
          .events.filter(
            (event) =>
              "runtimeSessionId" in event.payload && event.payload.runtimeSessionId === spawned.runtimeSessionId,
          );
        const cancellationEvents = events.filter((event) => event.type === "runtime_session_cancelled");
        assert.equal(cancellationEvents.length, 1);
        assert.deepEqual(cancellationEvents[0]?.actor, {
          principal: { personId: "owner" },
          executor: null,
        });
        const repeat = await rpc(host, auth, "repo.agentRuntime.cancel", {
          repo: { repoId },
          payload: { runtimeSessionId: spawned.runtimeSessionId },
        });
        assert.equal(repeat.outcome, "applied");
        assert.equal(repeat.detail, "already-exited");
        assert.equal(
          makeTaskEventReader({ repoId, rootDir: root })
            .read()
            .events.filter(
              (event) =>
                event.type === "runtime_session_cancelled" &&
                event.payload.runtimeSessionId === spawned.runtimeSessionId,
            ).length,
          1,
        );
        const missing = await rpc(host, auth, "repo.agentRuntime.cancel", {
          repo: { repoId },
          payload: { runtimeSessionId: "runtime_missing" },
        });
        assert.equal(missing.outcome, "op_rejected");
        assert.equal(missing.code, "execution_scope_mismatch");
      } finally {
        attached.close();
      }
    } finally {
      await host.close();
      removeTempRepository(parent);
    }
  },
);

test("agy consumes only its closed stream-json event protocol", { timeout: 300_000 }, async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-runtime-agy-events-")),
    root = path.join(parent, "repo"),
    userRoot = path.join(parent, "user"),
    repoId = "runtime-agy-events",
    uid = process.getuid?.() ?? 0;
  let installation = {
    installationId: "installation-agy",
    kindId: "agy" as const,
    executablePath: "/opt/witnessed/agy",
    version: "1.1.15",
    observedAt: "2026-08-19T00:00:00.000Z",
  };
  initIngressRepo(root, uid);
  signInPolicyTestUser(userRoot, "owner", [repoId], "admin");
  registerDaemonRepo({
    canonicalRoot: root,
    repoId,
    userRoot,
    createConvenienceLinks: false,
  });
  const agyStub = writeProviderExecutable(
    path.join(parent, "agy-stub"),
    'if (process.argv.includes("models")) console.log("gemini-3.1-pro-low\\tfixture");\nelse process.exit(0);\n',
  );
  installation = { ...installation, executablePath: agyStub };
  let unknown = false;
  const auth = {
      transportKind: "unix-socket",
      unixSocketOwnerBoundary: {
        ownerUid: uid,
        source: "unix-socket-filesystem-owner-boundary",
      },
    } as const,
    host = await openDaemonHost({
      daemonId: "runtime-agy-events",
      userRoot,
      runtimeDiscover: () => [installation],
      runtimeLaunch: (prepared, persistence) => {
        assert.deepEqual(prepared.args, [
          "--output-format",
          "stream-json",
          "--print-timeout",
          "0",
          "--model",
          "gemini-3.1-pro-low",
          "--dangerously-skip-permissions",
          "--effort",
          "low",
        ]);
        const output = unknown
          ? [{ event: "future_event", text: "must not become a result" }]
          : [
              { event: "init", conversation_id: "agy-conversation" },
              {
                event: "step_update",
                step_update: {
                  conversation_id: "agy-conversation",
                  step_index: 1,
                  state: "ACTIVE",
                  step_type: "agent_response",
                  text_delta: "live",
                },
              },
              {
                event: "result",
                result: {
                  conversation_id: "agy-conversation",
                  status: "SUCCESS",
                  response: "AGY-OK",
                },
              },
            ];
        return {
          ...fixtureRuntimeProcess(t, persistence),
          onOutput: (listener) => {
            queueMicrotask(() => output.forEach((frame) => listener(`${JSON.stringify(frame)}\n`)));
          },
          onErrorOutput: () => undefined,
          onExit: (listener) => {
            queueMicrotask(() => listener(0));
          },
        };
      },
    });
  try {
    await host.attachmentsSettled();
    await host.runtimeInstance(
      "daemon.runtimeInstance.create",
      {
        instanceId: "agy-provider",
        name: "agy provider",
        kindId: "agy",
        installationId: installation.installationId,
        providerId: "google",
        models: ["gemini-3.1-pro-low"],
        agy: { effort: "low" },
        authMode: "subscription",
      },
      auth,
    );
    const succeeded = await rpc(host, auth, "repo.agentRuntime.spawn", {
      repo: { repoId },
      payload: {
        runtimeInstanceId: "agy-provider",
        cwd: { scope: "repo-root" },
        prompt: "Structured result",
        effort: "low",
        taskId: null,
        dispatchKey: "agy-structured",
      },
    });
    assert.equal(succeeded.outcome, "applied", JSON.stringify(succeeded));
    const read = await waitForArrival(async () => {
      const value = await rpc(host, auth, "repo.agentRuntime.sessions.read", {
        repo: { repoId },
        payload: { runtimeSessionId: succeeded.runtimeSessionId },
      });
      return value.result ? value : null;
    }, watchDirectoryArrival(parent));
    assert.equal((read.session as Record<string, unknown>).providerSessionId, "agy-conversation");
    assert.equal((read.result as Record<string, unknown>).text, "AGY-OK");
    assert.equal((read.session as { activity: { outcome: string } }).activity.outcome, "succeeded");
    unknown = true;
    const rejected = await rpc(host, auth, "repo.agentRuntime.spawn", {
      repo: { repoId },
      payload: {
        runtimeInstanceId: "agy-provider",
        cwd: { scope: "repo-root" },
        prompt: "Unknown event",
        effort: "low",
        taskId: null,
        dispatchKey: "agy-unknown",
      },
    });
    assert.equal(rejected.outcome, "applied", JSON.stringify(rejected));
    const rejectedRead = await waitForArrival(async () => {
      const value = await rpc(host, auth, "repo.agentRuntime.sessions.read", {
        repo: { repoId },
        payload: { runtimeSessionId: rejected.runtimeSessionId },
      });
      // See the comment above the first occurrence of this guard: a read racing the writer's
      // projection catch-up can return a receipt with no `session` yet.
      return (value.session as { activity?: { outcome: unknown } } | undefined)?.activity?.outcome ? value : null;
    }, watchDirectoryArrival(parent));
    // The out-of-protocol event never becomes a result, and with no structured provider outcome
    // the zero exit alone settles unknown instead of restating success.
    assert.equal((rejectedRead.session as { activity: { outcome: string } }).activity.outcome, "unknown");
    assert.equal((rejectedRead.result as Record<string, unknown>).text, "");
  } finally {
    await host.close();
    removeTempRepository(parent);
  }
});

test(
  "daemon ingress passes Claude effort and Codex fast through to the witnessed CLIs",
  { timeout: 300_000 },
  async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-runtime-claude-effort-ingress-")),
      root = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      repoId = "runtime-claude-effort-ingress",
      uid = process.getuid?.() ?? 0,
      argsPath = path.join(parent, "claude-args.json"),
      codexArgsPath = path.join(parent, "codex-args.json"),
      executablePath = writeProviderStub(path.join(parent, "claude-stub"), "claude", argsPath),
      codexExecutablePath = writeProviderStub(path.join(parent, "codex-stub"), "codex", codexArgsPath),
      claudeInstallation = {
        installationId: "installation-claude-effort",
        kindId: "claude" as const,
        executablePath,
        version: "2.1.305 (Claude Code)",
        observedAt: "2026-08-30T00:00:00.000Z",
      },
      codexInstallation = {
        installationId: "installation-codex-fast",
        kindId: "codex" as const,
        executablePath: codexExecutablePath,
        version: "0.150.1",
        observedAt: "2026-08-30T00:00:00.000Z",
      },
      auth = {
        transportKind: "unix-socket",
        unixSocketOwnerBoundary: {
          ownerUid: uid,
          source: "unix-socket-filesystem-owner-boundary",
        },
      } as const;
    initIngressRepo(root, uid);
    signInPolicyTestUser(userRoot, "owner", [repoId], "admin");
    registerDaemonRepo({ canonicalRoot: root, repoId, userRoot, createConvenienceLinks: false });
    const host = await openDaemonHost({
        daemonId: "runtime-claude-effort-ingress",
        userRoot,
        runtimeDiscover: () => [claudeInstallation, codexInstallation],
      }),
      endpoint = localUserDaemonEndpoint(userRoot, "runtime-claude-effort-ingress"),
      transport = createUnixSocketTransportServer({
        daemonId: "runtime-claude-effort-ingress",
        socketPath: endpoint,
        createProtocolServer: (authContext, emit) =>
          createJsonRpcProtocolServer({ host, build: { commit: null }, authContext, emit }),
      });
    await transport.start();
    try {
      await host.attachmentsSettled();
      await host.runtimeInstance(
        "daemon.runtimeInstance.create",
        {
          instanceId: "claude-effort-provider",
          name: "Claude effort provider",
          kindId: "claude",
          installationId: claudeInstallation.installationId,
          providerId: "anthropic",
          models: ["claude-fable-5"],
          claude: {},
          authMode: "subscription",
        },
        auth,
      );
      await host.runtimeInstance(
        "daemon.runtimeInstance.create",
        {
          instanceId: "codex-fast-provider",
          name: "Codex fast provider",
          kindId: "codex",
          installationId: codexInstallation.installationId,
          providerId: "openai",
          models: ["gpt-5.6-sol"],
          codex: {},
          authMode: "subscription",
        },
        auth,
      );
      const childEnv = {
          ...process.env,
          HARNESS_DAEMON_USER_ROOT: userRoot,
          HARNESS_DAEMON_ID: "runtime-claude-effort-ingress",
          HARNESS_DAEMON_REPO_ID: repoId,
          HARNESS_DAEMON_ENDPOINT: endpoint,
        },
        expectedArgs = [
          "-p",
          "--verbose",
          "--settings",
          '{"attribution":{"commit":"","pr":"","sessionUrl":false}}',
          "--output-format",
          "stream-json",
          "--permission-mode",
          "bypassPermissions",
          "--model",
          "claude-fable-5",
          "--effort",
          "high",
          "--strict-mcp-config",
        ],
        spawned = await spawnCli(
          [
            "--root",
            root,
            "--json",
            "runtime",
            "run",
            "claude-effort-provider",
            "--effort",
            "high",
            "--prompt",
            "probe",
            "--detach",
          ],
          childEnv,
        );
      assert.equal(spawned.status, 0, `${spawned.stderr}\n${spawned.stdout}`);
      // This case witnesses provider argv; settlement is covered above. Wait for the witness
      // directly instead of including canonical settlement in spawnCli's process deadline.
      assert.deepEqual(await recordedArgs(argsPath), expectedArgs);
      const fastSpawned = await spawnCli(
        ["--root", root, "--json", "runtime", "run", "codex-fast-provider", "--fast", "--prompt", "probe", "--detach"],
        childEnv,
      );
      assert.equal(fastSpawned.status, 0, `${fastSpawned.stderr}\n${fastSpawned.stdout}`);
      assert.deepEqual(await recordedArgs(codexArgsPath), [
        "exec",
        "--json",
        "--ignore-user-config",
        "--sandbox",
        "danger-full-access",
        "--model",
        "gpt-5.6-sol",
        "--config",
        'service_tier="fast"',
        "--config",
        'web_search="disabled"',
        "--config",
        'shell_environment_policy={inherit="all",ignore_default_excludes=true,exclude=[],include_only=[]}',
        "-",
      ]);
      const unsupported = await spawnCli(
        [
          "--root",
          root,
          "--json",
          "runtime",
          "run",
          "claude-effort-provider",
          "--fast",
          "--prompt",
          "reject",
          "--no-stream",
        ],
        childEnv,
      );
      assert.notEqual(unsupported.status, 0);
      assert.equal((JSON.parse(unsupported.stdout) as Record<string, unknown>).code, "invalid_runtime_fast");
      const rejected = await spawnCli(
        [
          "--root",
          root,
          "--json",
          "runtime",
          "run",
          "claude-effort-provider",
          "--effort",
          "turbo",
          "--prompt",
          "reject",
          "--no-stream",
        ],
        childEnv,
      );
      assert.equal(rejected.status, 2, `${rejected.stderr}\n${rejected.stdout}`);
      assert.equal((JSON.parse(rejected.stdout) as Record<string, unknown>).code, "invalid_runtime_effort");
      const rejectedIngress = await rpc(host, auth, "repo.agentRuntime.spawn", {
        repo: { repoId },
        payload: {
          runtimeInstanceId: "claude-effort-provider",
          cwd: { scope: "repo-root" },
          prompt: "reject",
          effort: "turbo",
          taskId: null,
          dispatchKey: "claude-effort-turbo",
        },
      });
      assert.equal(rejectedIngress.outcome, "op_rejected", JSON.stringify(rejectedIngress));
      assert.equal(rejectedIngress.code, "invalid_runtime_effort");
      assert.deepEqual(JSON.parse(readFileSync(argsPath, "utf8")), expectedArgs);
    } finally {
      await transport.stop();
      await host.close();
      removeTempRepository(parent);
    }
  },
);

/**
 * The stub records provider argv with one writeFileSync; file existence races its content, so
 * readiness means the record parses as a non-empty argv array, not that the path exists.
 */
async function recordedArgs(argsPath: string): Promise<readonly string[]> {
  return await waitForArrival(() => {
    if (!existsSync(argsPath)) return null;
    try {
      const parsed: unknown = JSON.parse(readFileSync(argsPath, "utf8"));
      return Array.isArray(parsed) && parsed.length > 0 ? (parsed as readonly string[]) : null;
    } catch (error) {
      consumeKnownError(error);
      return null;
    }
  }, watchFileArrival(argsPath));
}
