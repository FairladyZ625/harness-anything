// harness-test-tier: integration
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import type { CredentialPort } from "../src/daemon-host/agent-runtime-credential-port.ts";
import { localUserDaemonEndpoint } from "../src/daemon-host/client/local-daemon-target.ts";
import { openDecisionProviderService } from "../src/daemon-host/decision-provider.ts";
import {
  createJsonRpcProtocolServer,
  createUnixSocketTransportServer,
  openDaemonHost,
} from "../src/daemon-host/index.ts";
import { createDecisionReviewIndependenceCases } from "./decision-provider-review-independence.cases.ts";

// --- Original host: decision-provider.integration.test.ts ---
describe("decision-provider", () => {
  test("Decisions provider CRUD, probe, and port keep credentials private and return advisory distributions", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-decision-provider-")),
      credentials = new Map<string, string>(),
      references: string[] = [],
      vault: CredentialPort = {
        issue: () => {
          const reference = `credential:v1:key-${references.length + 1}`;
          references.push(reference);
          return reference;
        },
        store: async (reference, secret) => void credentials.set(reference, secret),
        resolve: async (reference) => {
          const secret = credentials.get(reference);
          if (!secret) throw Object.assign(new Error("unavailable"), { code: "runtime_credential_unavailable" });
          return secret;
        },
        remove: async (reference) => void credentials.delete(reference),
      };
    let invocation: unknown = null,
      probeKey: string | null = null,
      probeServerUrl: string | undefined;
    const service = openDecisionProviderService({
      userRoot: parent,
      vault,
      now: () => "2026-10-19T00:00:00.000Z",
      invokeDecision: async (input) => {
        if (input.question.type === "noul") {
          probeKey = input.apiKey;
          probeServerUrl = input.serverURL;
        } else {
          invocation = input;
        }
        return {
          model: "openrouter/model-resolved",
          provider: "route-a",
          usage: { inputTokens: 21, outputTokens: 4, cost: 0.002 },
          answers: {
            decision: { type: "choice", choice: "accept", probabilities: { accept: 0.82, reject: 0.18 } },
          },
        };
      },
    });
    const secret = "provider-secret-that-must-not-be-returned";
    try {
      const created = await service.command({
        kind: "provider-create",
        type: "decisions",
        providerId: "review-choice",
        name: "Review choice",
        model: "openrouter/model-requested",
        apiKey: `  ${secret}  `,
      });
      assert.equal((created.provider as { auth: { credentialRef: string } }).auth.credentialRef, references[0]);
      assert.equal(JSON.stringify(created).includes(secret), false);
      const file = readFileSync(path.join(parent, "decision-providers.json"), "utf8");
      assert.equal(file.includes(secret), false);
      if (process.platform !== "win32")
        assert.equal(statSync(path.join(parent, "decision-providers.json")).mode & 0o777, 0o600);

      const probed = await service.command({ kind: "provider-probe", providerId: "review-choice" });
      assert.equal(probeKey, secret);
      // No configured base URL means "let the SDK's Decisions operation default apply".
      assert.equal(probeServerUrl, undefined);
      assert.deepEqual((probed.provider as { probe: unknown }).probe, {
        state: "ready",
        checkedAt: "2026-10-19T00:00:00.000Z",
      });
      assert.equal(JSON.stringify(probed).includes(secret), false);

      const request = {
        subjectRef: "task/review-1",
        providerId: "review-choice",
        questionSetVersion: "review/v1",
        state: ["A commit changes the GUI provider catalog."] as const,
        question: {
          type: "choice" as const,
          prompt: "Should this change be accepted?",
          options: [
            { id: "accept", text: "Accept" },
            { id: "reject", text: "Reject" },
          ],
          criteria: {
            accept: "The behavior meets the task contract.",
            reject: "The change breaks a required boundary.",
          },
        },
      };
      const result = await service.port.decide(request);
      assert.ok(invocation !== undefined);
      const { timeoutMs, ...invocationWithoutTimeout } = invocation as typeof invocation & {
        readonly timeoutMs?: number;
      };
      assert.equal(typeof timeoutMs, "number");
      assert.ok(timeoutMs! > 0 && timeoutMs! <= 30_000);
      assert.deepEqual(invocationWithoutTimeout, {
        apiKey: secret,
        serverURL: undefined,
        model: "openrouter/model-requested",
        state: request.state,
        question: {
          type: "choice",
          instructions: request.question.prompt,
          criteria: {
            accept: { label: "Accept", criterion: request.question.criteria.accept },
            reject: { label: "Reject", criterion: request.question.criteria.reject },
          },
        },
      });
      assert.equal(Object.getPrototypeOf(result.distribution), null);
      assert.deepEqual(result.distribution, Object.assign(Object.create(null), { accept: 0.82, reject: 0.18 }));
      assert.equal(result.result.type, "choice");
      assert.equal(result.result.selected, "accept");
      assert.equal(result.authoritative, false);
      assert.equal(result.disposition, "advisory");
      assert.equal(result.subjectRef, request.subjectRef);
      assert.equal(result.provider.resolvedModel, "openrouter/model-resolved");
      assert.equal(result.usage.inputTokens, 21);
      assert.equal(typeof result.__advisoryDecisionBrand, "symbol");

      const updated = await service.command({ kind: "provider-update", providerId: "review-choice", enabled: false });
      assert.equal((updated.provider as { enabled: boolean }).enabled, false);
      await assert.rejects(
        service.port.decide(request),
        (error: unknown) =>
          typeof error === "object" && error !== null && "code" in error && error.code === "provider_disabled",
      );
      const deleted = await service.command({ kind: "provider-delete", providerId: "review-choice" });
      assert.equal(deleted.deletedProviderId, "review-choice");
      assert.equal(credentials.has(references[0]!), false);
      assert.deepEqual(service.list(), []);
    } finally {
      removeTempRepository(parent);
    }
  });

  test("Decisions provider probe exercises the same decisions endpoint as a real decision", async (t) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-decision-provider-endpoint-")),
      requests: { readonly method: string; readonly url: string }[] = [],
      vault: CredentialPort = {
        issue: () => "credential:v1:probe-key",
        store: async () => undefined,
        resolve: async () => "probe-key",
        remove: async () => undefined,
      },
      decisionsBody = {
        model: "openrouter/model-resolved",
        usage: { input_tokens: 3, output_tokens: 1 },
        answers: { decision: { type: "noul", noul: 0.75 } },
      };
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? new Request(input, init) : new Request(input, init),
        url = request.url,
        path = new URL(url).pathname;
      requests.push({ method: request.method, url });
      if (request.method === "POST" && path === "/api/alpha/decisions")
        return new Response(JSON.stringify(decisionsBody), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      return new Response(JSON.stringify({ error: { code: 404, message: "Invalid URL" } }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    });
    const service = openDecisionProviderService({
      userRoot: parent,
      vault,
      now: () => "2026-10-23T00:00:00.000Z",
    });
    try {
      await service.command({
        kind: "provider-create",
        type: "decisions",
        providerId: "default-endpoint",
        name: "Default endpoint",
        model: "openrouter/model-requested",
        credentialRef: "credential:v1:probe-key",
      });
      const probed = await service.command({ kind: "provider-probe", providerId: "default-endpoint" });
      assert.deepEqual((probed.provider as { probe: unknown }).probe, {
        state: "ready",
        checkedAt: "2026-10-23T00:00:00.000Z",
      });

      const result = await service.port.decide({
        subjectRef: "task/endpoint",
        providerId: "default-endpoint",
        questionSetVersion: "review/v1",
        state: ["A commit changes the GUI provider catalog."],
        question: {
          type: "noul",
          prompt: "Should this change be accepted?",
          criteria: { true: "It meets the contract.", false: "It breaks a boundary." },
        },
      });
      assert.equal(result.result.type, "noul");
      // The probe and the real decision must address the same native Decisions endpoint path.
      assert.deepEqual(
        requests.map(({ method, url }) => `${method} ${new URL(url).pathname}`),
        ["POST /api/alpha/decisions", "POST /api/alpha/decisions"],
      );

      // Explicit default baseUrl (`https://openrouter.ai/api/alpha`) and legacy root override
      // (`https://openrouter.ai`) must deterministically resolve to the exact same `/api/alpha/decisions`
      // endpoint without duplicating `/api/alpha`.
      for (const [providerId, baseUrl] of [
        ["explicit-alpha-endpoint", "https://openrouter.ai/api/alpha"],
        ["legacy-root-endpoint", "https://openrouter.ai"],
      ] as const) {
        await service.command({
          kind: "provider-create",
          type: "decisions",
          providerId,
          name: providerId,
          model: "openrouter/model-requested",
          baseUrl,
          credentialRef: "credential:v1:probe-key",
        });
        requests.length = 0;
        const probeRes = await service.command({ kind: "provider-probe", providerId });
        assert.equal((probeRes.provider as { probe: { state: string } }).probe.state, "ready");
        assert.deepEqual(
          requests.map(({ method, url }) => `${method} ${new URL(url).pathname}`),
          ["POST /api/alpha/decisions"],
        );
      }

      await service.command({
        kind: "provider-create",
        type: "decisions",
        providerId: "v1-endpoint",
        name: "V1 endpoint",
        model: "openrouter/model-requested",
        baseUrl: "https://openrouter.ai/api/v1",
        credentialRef: "credential:v1:probe-key",
      });
      requests.length = 0;
      await assert.rejects(service.command({ kind: "provider-probe", providerId: "v1-endpoint" }), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal((error as Error & { code?: string }).code, "decision_transport");
        assert.match(error.message, /HTTP 404/u);
        assert.match(error.message, /NotFoundResponseError/u);
        assert.match(error.message, /code=http_404/u);
        assert.doesNotMatch(error.message, /Invalid URL/u);
        assert.equal(error.message.match(/HTTP 404/gu)?.length, 1);
        return true;
      });
      assert.deepEqual(
        requests.map(({ method, url }) => `${method} ${new URL(url).pathname}`),
        ["POST /api/v1/api/alpha/decisions"],
      );
      assert.deepEqual(service.list().find(({ providerId }) => providerId === "v1-endpoint")?.probe, {
        state: "failed",
        checkedAt: "2026-10-23T00:00:00.000Z",
        code: "decision_transport",
      });
    } finally {
      removeTempRepository(parent);
    }
  });

  test("Decisions provider returns an empty list only when its file is absent", () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-decision-provider-read-"));
    try {
      const missing = openDecisionProviderService({ userRoot: parent });
      assert.deepEqual(missing.read(), []);

      writeFileSync(path.join(parent, "decision-providers.json"), "not-json");
      const corrupt = openDecisionProviderService({ userRoot: parent });
      assert.throws(() => corrupt.read(), SyntaxError);
    } finally {
      removeTempRepository(parent);
    }
  });

  test("Decisions provider maps credential unavailability and propagates other vault failures", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-decision-provider-vault-"));
    let resolveFailure: Error = Object.assign(new Error("unavailable"), { code: "runtime_credential_unavailable" });
    const vault: CredentialPort = {
        issue: () => "credential:v1:test-key",
        store: async () => undefined,
        resolve: async () => {
          throw resolveFailure;
        },
        remove: async () => undefined,
      },
      service = openDecisionProviderService({ userRoot: parent, vault });
    try {
      await service.command({
        kind: "provider-create",
        type: "decisions",
        providerId: "decision-a",
        name: "Decision A",
        model: "model-a",
        credentialRef: "credential:v1:test-key",
      });
      await assert.rejects(
        service.command({ kind: "provider-probe", providerId: "decision-a" }),
        (error: unknown) =>
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          error.code === "provider_credential_unavailable",
      );
      assert.equal(service.list()[0]?.probe.state, "failed");

      const unexpected = new Error("vault implementation failed");
      resolveFailure = unexpected;
      await assert.rejects(
        service.port.decide({
          subjectRef: "task/a",
          providerId: "decision-a",
          questionSetVersion: "choice/v1",
          state: ["text"],
          question: {
            type: "choice",
            prompt: "Choose",
            options: [
              { id: "yes", text: "Yes" },
              { id: "no", text: "No" },
            ],
            criteria: { yes: "yes", no: "no" },
          },
        }),
        (error: unknown) => error === unexpected,
      );
    } finally {
      removeTempRepository(parent);
    }
  });

  test("DecisionPort rejects malformed distributions as protocol failures", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-decision-provider-invalid-")),
      vault: CredentialPort = {
        issue: () => "credential:v1:test-key",
        store: async () => undefined,
        resolve: async () => "test-key",
        remove: async () => undefined,
      },
      service = openDecisionProviderService({
        userRoot: parent,
        vault,
        invokeDecision: async () => ({
          model: "model-a",
          usage: { inputTokens: 1, outputTokens: 1 },
          answers: { decision: { type: "choice", choice: "yes", probabilities: { yes: 1 } } },
        }),
      });
    try {
      await service.command({
        kind: "provider-create",
        type: "decisions",
        providerId: "decision-a",
        name: "Decision A",
        model: "model-a",
        credentialRef: "credential:v1:test-key",
      });
      await assert.rejects(
        service.port.decide({
          subjectRef: "task/a",
          providerId: "decision-a",
          questionSetVersion: "choice/v1",
          state: ["text"],
          question: {
            type: "choice",
            prompt: "Choose",
            options: [
              { id: "yes", text: "Yes" },
              { id: "no", text: "No" },
            ],
            criteria: { yes: "yes", no: "no" },
          },
        }),
        (error: unknown) =>
          typeof error === "object" && error !== null && "code" in error && error.code === "decision_protocol_invalid",
      );
    } finally {
      removeTempRepository(parent);
    }
  });

  test("DecisionPort retries a transient rate limit and returns the later real decision", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-decision-provider-rate-limit-retry-")),
      calls: number[] = [],
      delays: number[] = [],
      vault: CredentialPort = {
        issue: () => "credential:v1:test-key",
        store: async () => undefined,
        resolve: async () => "test-key",
        remove: async () => undefined,
      },
      service = openDecisionProviderService({
        userRoot: parent,
        vault,
        random: () => 0.999999,
        sleep: async (delayMs) => void delays.push(delayMs),
        invokeDecision: async () => {
          calls.push(calls.length + 1);
          if (calls.length === 1) throw Object.assign(new Error("rate limited"), { code: "decision_rate_limited" });
          return {
            model: "model-a",
            usage: { inputTokens: 1, outputTokens: 1 },
            answers: { decision: { type: "noul", noul: 0.75 } },
          };
        },
      });
    try {
      await service.command({
        kind: "provider-create",
        type: "decisions",
        providerId: "decision-a",
        name: "Decision A",
        model: "model-a",
        credentialRef: "credential:v1:test-key",
      });
      const result = await service.port.decide({
        subjectRef: "dispatch/rate-limit",
        providerId: "decision-a",
        questionSetVersion: "noul/v1",
        state: ["text"],
        question: {
          type: "noul",
          prompt: "Choose",
          criteria: { true: "yes", false: "no" },
        },
      });
      assert.equal(result.result.type, "noul");
      assert.equal(calls.length, 2);
      assert.deepEqual(delays, [250]);
    } finally {
      removeTempRepository(parent);
    }
  });

  test("DecisionPort exhausts transient retries without hiding the rate-limit reason", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-decision-provider-rate-limit-exhausted-")),
      calls: number[] = [],
      delays: number[] = [],
      vault: CredentialPort = {
        issue: () => "credential:v1:test-key",
        store: async () => undefined,
        resolve: async () => "test-key",
        remove: async () => undefined,
      },
      service = openDecisionProviderService({
        userRoot: parent,
        vault,
        random: () => 0.999999,
        sleep: async (delayMs) => void delays.push(delayMs),
        invokeDecision: async () => {
          calls.push(calls.length + 1);
          throw Object.assign(new Error("rate limited"), { code: "decision_rate_limited" });
        },
      });
    try {
      await service.command({
        kind: "provider-create",
        type: "decisions",
        providerId: "decision-a",
        name: "Decision A",
        model: "model-a",
        credentialRef: "credential:v1:test-key",
      });
      await assert.rejects(
        service.port.decide({
          subjectRef: "dispatch/rate-limit",
          providerId: "decision-a",
          questionSetVersion: "noul/v1",
          state: ["text"],
          question: {
            type: "noul",
            prompt: "Choose",
            criteria: { true: "yes", false: "no" },
          },
        }),
        (error: unknown) =>
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          error.code === "decision_rate_limited" &&
          "retries" in error &&
          error.retries === 2 &&
          error instanceof Error &&
          error.message.includes("重试 2 次后仍限流"),
      );
      assert.equal(calls.length, 3);
      assert.deepEqual(delays, [250, 500]);
    } finally {
      removeTempRepository(parent);
    }
  });

  test("DecisionPort reports controlled HTTP status and diagnostic codes of terminal failures without leaking upstream prose", async (t) => {
    const scenarios = [
      {
        label: "unauthorized",
        status: 401,
        name: "UnauthorizedResponseError",
        code: "provider_credential_unavailable",
        diagnosticCode: "http_401",
        upstreamCode: "SECRET_AUTH_TAG_401",
        providerMessage: "No auth credentials found",
      },
      {
        label: "payment required",
        status: 402,
        name: "PaymentRequiredResponseError",
        code: "decision_transport",
        diagnosticCode: "http_402",
        upstreamCode: "BILLING_ACCOUNT_998",
        providerMessage: "Insufficient credits to run this request",
      },
      {
        label: "unsupported endpoint",
        status: 404,
        name: "NotFoundResponseError",
        code: "decision_transport",
        diagnosticCode: "http_404",
        upstreamCode: "INTERNAL_ROUTE_404",
        providerMessage: "Invalid URL",
      },
    ] as const;
    for (const scenario of scenarios) {
      await t.test(scenario.label, async () => {
        const parent = mkdtempSync(path.join(tmpdir(), `ha-decision-provider-${scenario.label.replaceAll(" ", "-")}-`)),
          calls: number[] = [],
          vault: CredentialPort = {
            issue: () => "credential:v1:test-key",
            store: async () => undefined,
            resolve: async () => "test-key",
            remove: async () => undefined,
          },
          service = openDecisionProviderService({
            userRoot: parent,
            vault,
            sleep: async () => undefined,
            invokeDecision: async () => {
              calls.push(calls.length + 1);
              const providerErrorBody = { error: { code: scenario.upstreamCode, message: scenario.providerMessage } };
              throw Object.assign(new Error(scenario.providerMessage), {
                name: scenario.name,
                statusCode: scenario.status,
                error: providerErrorBody.error,
                data$: { ...providerErrorBody, body$: JSON.stringify(providerErrorBody) },
              });
            },
          });
        try {
          await service.command({
            kind: "provider-create",
            type: "decisions",
            providerId: "decision-a",
            name: "Decision A",
            model: "baseten/elephant-1:free",
            credentialRef: "credential:v1:test-key",
          });
          await assert.rejects(
            service.port.decide({
              subjectRef: "dispatch/terminal-failure",
              providerId: "decision-a",
              questionSetVersion: "noul/v1",
              state: ["text"],
              question: { type: "noul", prompt: "Choose", criteria: { true: "yes", false: "no" } },
            }),
            (error: unknown) => {
              assert.ok(error instanceof Error);
              assert.equal((error as Error & { code?: string }).code, scenario.code);
              assert.equal((error as Error & { retries?: number }).retries, 0);
              assert.match(error.message, new RegExp(`HTTP ${String(scenario.status)}`, "u"));
              assert.ok(error.message.includes(scenario.name), error.message);
              assert.ok(error.message.includes(`code=${scenario.diagnosticCode}`), error.message);
              assert.equal(error.message.includes(scenario.providerMessage), false, error.message);
              assert.equal(error.message.includes(scenario.upstreamCode), false, error.message);
              return true;
            },
          );
          // 401/402/404 are terminal: the controlled classification is visible, upstream prose is not, and nothing retries.
          assert.equal(calls.length, 1);
        } finally {
          removeTempRepository(parent);
        }
      });
    }
  });

  test("a model removed from the free tier is a configuration fault with an operator command", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-decision-provider-model-removed-")),
      calls: number[] = [],
      providerMessage =
        "This model is unavailable for free. The paid version is available now - use this slug instead: baseten/elephant-1",
      vault: CredentialPort = {
        issue: () => "credential:v1:test-key",
        store: async () => undefined,
        resolve: async () => "test-key",
        remove: async () => undefined,
      },
      service = openDecisionProviderService({
        userRoot: parent,
        vault,
        now: () => "2026-11-01T00:00:00.000Z",
        sleep: async () => {
          throw new Error("a model-unavailable 404 must not be retried");
        },
        invokeDecision: async () => {
          calls.push(calls.length + 1);
          const providerErrorBody = { error: { code: 404, message: providerMessage } };
          throw Object.assign(new Error(providerMessage), {
            name: "NotFoundResponseError",
            statusCode: 404,
            error: providerErrorBody.error,
            data$: { ...providerErrorBody, body$: JSON.stringify(providerErrorBody) },
          });
        },
      });
    try {
      await service.command({
        kind: "provider-create",
        type: "decisions",
        providerId: "decision-a",
        name: "Decision A",
        model: "baseten/elephant-1:free",
        credentialRef: "credential:v1:test-key",
      });
      await assert.rejects(
        service.port.decide({
          subjectRef: "dispatch/model-removed",
          providerId: "decision-a",
          questionSetVersion: "noul/v1",
          state: ["text"],
          question: { type: "noul", prompt: "Choose", criteria: { true: "yes", false: "no" } },
        }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.equal((error as Error & { code?: string }).code, "decision_model_unavailable");
          assert.equal((error as Error & { retries?: number }).retries, 0);
          assert.match(error.message, /HTTP 404/u);
          assert.match(error.message, /code=model_unavailable/u);
          assert.match(error.message, /baseten\/elephant-1:free/u);
          assert.match(error.message, /ha provider update decision-a --model/u);
          assert.doesNotMatch(error.message, /unavailable for free/u);
          assert.doesNotMatch(error.message, /test-key/u);
          return true;
        },
      );
      assert.equal(calls.length, 1, "a removed model is terminal and must not be retried");
      const expectedProbe = {
        state: "failed",
        checkedAt: "2026-11-01T00:00:00.000Z",
        code: "decision_model_unavailable",
      };
      assert.deepEqual(service.read()[0]?.probe, expectedProbe);
      const persisted = JSON.parse(readFileSync(path.join(parent, "decision-providers.json"), "utf8")) as {
        providers: { readonly probe: unknown }[];
      };
      assert.deepEqual(persisted.providers[0]?.probe, expectedProbe);
    } finally {
      removeTempRepository(parent);
    }
  });

  test("a provider model update changes the model the next decision sends", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-decision-provider-model-update-")),
      models: string[] = [],
      vault: CredentialPort = {
        issue: () => "credential:v1:test-key",
        store: async () => undefined,
        resolve: async () => "test-key",
        remove: async () => undefined,
      },
      service = openDecisionProviderService({
        userRoot: parent,
        vault,
        invokeDecision: async (input) => {
          models.push(input.model);
          return {
            model: input.model,
            usage: { inputTokens: 1, outputTokens: 1 },
            answers: { decision: { type: "noul", noul: 0.5 } },
          };
        },
      });
    const request = {
      subjectRef: "dispatch/model-update",
      providerId: "decision-a",
      questionSetVersion: "noul/v1",
      state: ["text"] as const,
      question: { type: "noul" as const, prompt: "Choose", criteria: { true: "yes", false: "no" } },
    };
    try {
      await service.command({
        kind: "provider-create",
        type: "decisions",
        providerId: "decision-a",
        name: "Decision A",
        model: "model-a",
        credentialRef: "credential:v1:test-key",
      });
      await service.port.decide(request);
      const updated = await service.command({ kind: "provider-update", providerId: "decision-a", model: "model-b" });
      assert.equal((updated.provider as { model: string }).model, "model-b");
      assert.deepEqual((updated.provider as { probe: unknown }).probe, { state: "unknown" });
      await service.port.decide(request);
      assert.deepEqual(models, ["model-a", "model-b"]);
    } finally {
      removeTempRepository(parent);
    }
  });

  test("a decision failure does not mark a newer provider configuration as failed", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-decision-provider-model-race-")),
      providerMessage = "This model is unavailable for free. Use this slug instead: baseten/elephant-1",
      vault: CredentialPort = {
        issue: () => "credential:v1:test-key",
        store: async () => undefined,
        resolve: async () => "test-key",
        remove: async () => undefined,
      };
    const service = openDecisionProviderService({
      userRoot: parent,
      vault,
      invokeDecision: async () => {
        // The operator changes the model while the old model's request is in flight.
        await service.command({ kind: "provider-update", providerId: "decision-a", model: "model-b" });
        throw Object.assign(new Error(providerMessage), { name: "NotFoundResponseError", statusCode: 404 });
      },
    });
    try {
      await service.command({
        kind: "provider-create",
        type: "decisions",
        providerId: "decision-a",
        name: "Decision A",
        model: "model-a",
        credentialRef: "credential:v1:test-key",
      });
      await assert.rejects(
        service.port.decide({
          subjectRef: "dispatch/model-race",
          providerId: "decision-a",
          questionSetVersion: "noul/v1",
          state: ["text"],
          question: { type: "noul", prompt: "Choose", criteria: { true: "yes", false: "no" } },
        }),
        (error: unknown) =>
          error instanceof Error && (error as Error & { code?: string }).code === "decision_model_unavailable",
      );
      const current = service.read()[0];
      assert.equal(current?.model, "model-b");
      assert.deepEqual(current?.probe, { state: "unknown" });
    } finally {
      removeTempRepository(parent);
    }
  });

  test("a failure from a deleted configuration does not overwrite a recreated provider's probe", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-decision-provider-recreate-race-")),
      providerMessage = "This model is unavailable for free. Use this slug instead: baseten/elephant-1",
      vault: CredentialPort = {
        issue: () => "credential:v1:test-key",
        store: async () => undefined,
        resolve: async () => "test-key",
        remove: async () => undefined,
      };
    let requestStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      requestStarted = resolve;
    });
    let releaseFailure!: () => void;
    const failureGate = new Promise<void>((resolve) => {
      releaseFailure = resolve;
    });
    const service = openDecisionProviderService({
      userRoot: parent,
      vault,
      now: () => "2026-11-01T00:00:00.000Z",
      invokeDecision: async (input) => {
        if (input.model !== "model-a")
          return {
            model: "model-b-resolved",
            provider: "route-b",
            usage: { inputTokens: 3, outputTokens: 1, cost: 0 },
            answers: { decision: { type: "noul", noul: 0.9 } },
          };
        // The operator deletes this configuration and recreates the same provider id with another
        // model while the old model's request is still in flight.
        requestStarted();
        await failureGate;
        throw Object.assign(new Error(providerMessage), { name: "NotFoundResponseError", statusCode: 404 });
      },
    });
    try {
      await service.command({
        kind: "provider-create",
        type: "decisions",
        providerId: "decision-a",
        name: "Decision A",
        model: "model-a",
        credentialRef: "credential:v1:test-key",
      });
      const settledFailure = service.port
        .decide({
          subjectRef: "dispatch/recreate-race",
          providerId: "decision-a",
          questionSetVersion: "noul/v1",
          state: ["text"],
          question: { type: "noul", prompt: "Choose", criteria: { true: "yes", false: "no" } },
        })
        .then(
          () => {
            throw new Error("The stale configuration's failing decision unexpectedly resolved.");
          },
          (error: unknown) => error,
        );
      await started;
      await service.command({ kind: "provider-delete", providerId: "decision-a" });
      await service.command({
        kind: "provider-create",
        type: "decisions",
        providerId: "decision-a",
        name: "Decision A",
        model: "model-b",
        credentialRef: "credential:v1:test-key",
      });
      const probed = await service.command({ kind: "provider-probe", providerId: "decision-a" });
      assert.deepEqual((probed.provider as { probe: unknown }).probe, {
        state: "ready",
        checkedAt: "2026-11-01T00:00:00.000Z",
      });

      releaseFailure();
      const failure = await settledFailure;
      assert.equal((failure as { code?: string }).code, "decision_model_unavailable");
      const current = service.read()[0];
      assert.equal(current?.model, "model-b");
      assert.deepEqual(current?.probe, { state: "ready", checkedAt: "2026-11-01T00:00:00.000Z" });
    } finally {
      releaseFailure();
      removeTempRepository(parent);
    }
  });

  test("DecisionPort retries only failures with transient evidence and never echoes the API key", async (t) => {
    const apiKey = "sk-test-secret-value-12345",
      vault: CredentialPort = {
        issue: () => "credential:v1:test-key",
        store: async () => undefined,
        resolve: async () => apiKey,
        remove: async () => undefined,
      };
    await t.test("a 5xx response retries and keeps the final cause", async () => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-decision-provider-5xx-retry-")),
        calls: number[] = [],
        delays: number[] = [],
        service = openDecisionProviderService({
          userRoot: parent,
          vault,
          random: () => 0.999999,
          sleep: async (delayMs) => void delays.push(delayMs),
          invokeDecision: async () => {
            calls.push(calls.length + 1);
            throw Object.assign(new Error("upstream unavailable"), {
              name: "ServiceUnavailableResponseError",
              statusCode: 503,
            });
          },
        });
      try {
        await service.command({
          kind: "provider-create",
          type: "decisions",
          providerId: "decision-a",
          name: "Decision A",
          model: "model-a",
          credentialRef: "credential:v1:test-key",
        });
        await assert.rejects(
          service.port.decide({
            subjectRef: "dispatch/server-failure",
            providerId: "decision-a",
            questionSetVersion: "noul/v1",
            state: ["text"],
            question: { type: "noul", prompt: "Choose", criteria: { true: "yes", false: "no" } },
          }),
          (error: unknown) =>
            error instanceof Error &&
            error.message.includes("HTTP 503") &&
            error.message.includes("ServiceUnavailableResponseError") &&
            error.message.includes("Retried 2 time(s)"),
        );
        assert.equal(calls.length, 3);
        assert.deepEqual(delays, [250, 500]);
      } finally {
        removeTempRepository(parent);
      }
    });

    await t.test("a decision_transport error without transient evidence is not retried", async () => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-decision-provider-terminal-transport-")),
        calls: number[] = [],
        service = openDecisionProviderService({
          userRoot: parent,
          vault,
          sleep: async () => undefined,
          invokeDecision: async () => {
            calls.push(calls.length + 1);
            throw Object.assign(new Error("upstream rejected the request"), { code: "decision_transport" });
          },
        });
      try {
        await service.command({
          kind: "provider-create",
          type: "decisions",
          providerId: "decision-a",
          name: "Decision A",
          model: "model-a",
          credentialRef: "credential:v1:test-key",
        });
        await assert.rejects(
          service.port.decide({
            subjectRef: "dispatch/terminal-transport",
            providerId: "decision-a",
            questionSetVersion: "noul/v1",
            state: ["text"],
            question: { type: "noul", prompt: "Choose", criteria: { true: "yes", false: "no" } },
          }),
          (error: unknown) =>
            error instanceof Error &&
            (error as Error & { code?: string }).code === "decision_transport" &&
            !error.message.includes("Retried"),
        );
        assert.equal(calls.length, 1);
      } finally {
        removeTempRepository(parent);
      }
    });

    await t.test("the provider message never echoes the API key", async () => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-decision-provider-key-redaction-")),
        service = openDecisionProviderService({
          userRoot: parent,
          vault,
          sleep: async () => undefined,
          invokeDecision: async () => {
            throw Object.assign(new Error(`Incorrect API key provided: ${apiKey}.`), {
              name: "UnauthorizedResponseError",
              statusCode: 401,
            });
          },
        });
      try {
        await service.command({
          kind: "provider-create",
          type: "decisions",
          providerId: "decision-a",
          name: "Decision A",
          model: "model-a",
          credentialRef: "credential:v1:test-key",
        });
        await assert.rejects(
          service.port.decide({
            subjectRef: "dispatch/key-redaction",
            providerId: "decision-a",
            questionSetVersion: "noul/v1",
            state: ["text"],
            question: { type: "noul", prompt: "Choose", criteria: { true: "yes", false: "no" } },
          }),
          (error: unknown) =>
            error instanceof Error &&
            !error.message.includes(apiKey) &&
            !error.message.includes("Incorrect API key provided") &&
            error.message.includes("HTTP 401") &&
            error.message.includes("code=http_401"),
        );
      } finally {
        removeTempRepository(parent);
      }
    });
  });

  describe("decision-provider-cli-e2e", () => {
    function createMemoryVault(): CredentialPort {
      const store = new Map<string, string>();
      let sequence = 0;
      return {
        issue: () => `credential:v1:cli-e2e-${String(++sequence)}`,
        store: async (reference, value) => void store.set(reference, value),
        resolve: async (reference) => {
          const value = store.get(reference);
          if (!value) throw Object.assign(new Error("unavailable"), { code: "runtime_credential_unavailable" });
          return value;
        },
        remove: async (reference) => void store.delete(reference),
      };
    }

    function runCliJson(
      args: readonly string[],
      env: NodeJS.ProcessEnv,
    ): Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }> {
      const cli = path.resolve("packages/cli/src/index.ts");
      return new Promise((resolve) => {
        const child = spawn(process.execPath, [cli, "--json", ...args], {
          env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
          stdout += chunk;
        });
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
          stderr += chunk;
        });
        child.on("close", (status) => resolve({ status, stdout, stderr }));
      });
    }

    test("HA10-06: real CLI provider create/probe flows through isolated daemon RPC to loopback HTTP endpoints", async (t) => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-dp-cli-e2e-"));
      const userRoot = path.join(parent, "user");
      const daemonId = "dp-cli-e2e";
      mkdirSync(userRoot, { recursive: true, mode: 0o700 });
      const socketPath = localUserDaemonEndpoint(userRoot, daemonId);
      const vault = createMemoryVault();

      const apiKey = "sk-cli-e2e-loopback-secret-4242";
      const apiKeyFile = path.join(parent, "provider.key");
      writeFileSync(apiKeyFile, `${apiKey}\n`, { mode: 0o600 });

      const seen: {
        readonly path: string;
        readonly auth: string | undefined;
        readonly googKey: string | string[] | undefined;
      }[] = [];
      let openaiFailures = 0;
      let openaiHang = false;
      const sendOpenAiAnswer = (res: ServerResponse) => {
        if (res.destroyed) return;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            model: "deepseek-r1",
            usage: { prompt_tokens: 8, completion_tokens: 4 },
            choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ type: "noul", noul: 0.95 }) } }],
          }),
        );
      };
      const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          const reqPath = req.url ?? "";
          seen.push({ path: reqPath, auth: req.headers.authorization, googKey: req.headers["x-goog-api-key"] });
          if (reqPath === "/v1/chat/completions") {
            if (openaiHang) {
              openaiHang = false;
              // Leave the HTTP response open until client abort/server close so the configured requestTimeoutMs fires without timers.
              return;
            }
            if (openaiFailures > 0) {
              openaiFailures -= 1;
              res.writeHead(502, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: { message: "temporary gateway failure" } }));
              return;
            }
            sendOpenAiAnswer(res);
            return;
          }
          if (reqPath === "/v1beta/decisions") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                model: "gemini-decision-1",
                usage: { total_input_tokens: 12, total_output_tokens: 0 },
                answers: { decision: { type: "noul", noul: 0.99 } },
              }),
            );
            return;
          }
          res.writeHead(404);
          res.end();
        });
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;

      const host = await openDaemonHost({
        userRoot,
        daemonId,
        runtimeDiscover: () => [],
        runtimeCredentialPort: vault,
      });
      await host.attachmentsSettled();
      const transport = createUnixSocketTransportServer({
        daemonId,
        socketPath,
        createProtocolServer: (authContext, emit) =>
          createJsonRpcProtocolServer({
            host,
            build: { commit: null },
            authContext,
            emit,
          }),
      });
      await transport.start();

      t.after(async () => {
        await transport.stop();
        await host.close();
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
        removeTempRepository(parent);
      });

      const cliEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HARNESS_DAEMON_USER_ROOT: userRoot,
        HARNESS_DAEMON_ID: daemonId,
        HARNESS_DAEMON_ENDPOINT: socketPath,
        HARNESS_DAEMON_AUTOSTART: "0",
      };
      delete cliEnv.HARNESS_DAEMON_RELAY;

      // 1) Real CLI create + probe for openai-compatible
      const createOai = await runCliJson(
        [
          "provider",
          "create",
          "--type",
          "decisions",
          "--vendor",
          "openai-compatible",
          "--id",
          "cli-oai",
          "--name",
          "CLI OpenAI",
          "--model",
          "deepseek-r1",
          "--request-timeout-ms",
          "1000",
          "--max-retries",
          "0",
          "--base-url",
          `${origin}/v1`,
          "--api-key-file",
          apiKeyFile,
        ],
        cliEnv,
      );
      assert.equal(createOai.status, 0, createOai.stderr || createOai.stdout);
      assert.equal(createOai.stdout.includes(apiKey), false, "CLI create stdout must not leak API key");
      const createOaiJson = JSON.parse(createOai.stdout) as {
        ok: boolean;
        provider: { vendor: string; baseUrl: string; requestTimeoutMs?: number; maxRetries?: number };
      };
      assert.equal(createOaiJson.ok, true);
      assert.equal(createOaiJson.provider.vendor, "openai-compatible");
      assert.equal(createOaiJson.provider.baseUrl, `${origin}/v1`);
      assert.equal(createOaiJson.provider.requestTimeoutMs, 1000);
      assert.equal(createOaiJson.provider.maxRetries, 0);

      const updateOai = await runCliJson(
        ["provider", "update", "cli-oai", "--request-timeout-ms", "2000", "--max-retries", "1"],
        cliEnv,
      );
      assert.equal(updateOai.status, 0, updateOai.stderr || updateOai.stdout);
      const updateOaiJson = JSON.parse(updateOai.stdout) as {
        ok: boolean;
        provider: { requestTimeoutMs?: number; maxRetries?: number };
      };
      assert.equal(updateOaiJson.provider.requestTimeoutMs, 2000);
      assert.equal(updateOaiJson.provider.maxRetries, 1);

      const readBackOai = await runCliJson(["provider", "show", "cli-oai"], cliEnv);
      assert.equal(readBackOai.status, 0, readBackOai.stderr || readBackOai.stdout);
      const readBackOaiJson = JSON.parse(readBackOai.stdout) as {
        provider: { requestTimeoutMs?: number; maxRetries?: number };
      };
      assert.equal(readBackOaiJson.provider.requestTimeoutMs, 2000);
      assert.equal(readBackOaiJson.provider.maxRetries, 1);

      openaiFailures = 1;
      const requestsBeforeRetryProbe = seen.filter(({ path }) => path === "/v1/chat/completions").length;
      const probeOai = await runCliJson(["provider", "probe", "cli-oai"], cliEnv);
      assert.equal(probeOai.status, 0, probeOai.stderr || probeOai.stdout);
      const probeOaiJson = JSON.parse(probeOai.stdout) as { ok: boolean; probe: { state: string } };
      assert.equal(probeOaiJson.ok, true);
      assert.equal(probeOaiJson.probe.state, "ready");
      assert.equal(
        seen.filter(({ path }) => path === "/v1/chat/completions").length - requestsBeforeRetryProbe,
        2,
        "the persisted one-retry budget must be applied to the provider probe",
      );
      assert.equal(seen[0]?.path, "/v1/chat/completions");
      assert.equal(seen[0]?.auth, `Bearer ${apiKey}`);

      const updateTimeout = await runCliJson(
        ["provider", "update", "cli-oai", "--request-timeout-ms", "1000", "--max-retries", "0"],
        cliEnv,
      );
      assert.equal(updateTimeout.status, 0, updateTimeout.stderr || updateTimeout.stdout);
      const readBackTimeout = await runCliJson(["provider", "show", "cli-oai"], cliEnv);
      assert.equal(readBackTimeout.status, 0, readBackTimeout.stderr || readBackTimeout.stdout);
      const readBackTimeoutJson = JSON.parse(readBackTimeout.stdout) as {
        provider: { requestTimeoutMs?: number; maxRetries?: number };
      };
      assert.equal(readBackTimeoutJson.provider.requestTimeoutMs, 1000);
      assert.equal(readBackTimeoutJson.provider.maxRetries, 0);
      const requestsBeforeTimeoutProbe = seen.filter(({ path }) => path === "/v1/chat/completions").length;
      openaiHang = true;
      const timeoutProbe = await runCliJson(["provider", "probe", "cli-oai"], cliEnv);
      assert.notEqual(timeoutProbe.status, 0);
      assert.match(timeoutProbe.stdout + timeoutProbe.stderr, /decision_timeout/u);
      assert.equal(
        seen.filter(({ path }) => path === "/v1/chat/completions").length - requestsBeforeTimeoutProbe,
        1,
        "the persisted zero-retry timeout budget must stop after its timed-out first request",
      );

      // 2) Real CLI create + probe for google native Decisions API
      const googleRequestsBeforeProbe = seen.filter(({ path }) => path === "/v1beta/decisions").length;
      const createGoogle = await runCliJson(
        [
          "provider",
          "create",
          "--type",
          "decisions",
          "--vendor",
          "google",
          "--id",
          "cli-google",
          "--name",
          "CLI Google",
          "--model",
          "gemini-decision-1",
          "--base-url",
          `${origin}/v1beta`,
          "--api-key-file",
          apiKeyFile,
        ],
        cliEnv,
      );
      assert.equal(createGoogle.status, 0, createGoogle.stderr || createGoogle.stdout);

      const probeGoogle = await runCliJson(["provider", "probe", "cli-google"], cliEnv);
      assert.equal(probeGoogle.status, 0, probeGoogle.stderr || probeGoogle.stdout);
      const probeGoogleJson = JSON.parse(probeGoogle.stdout) as { ok: boolean; probe: { state: string } };
      assert.equal(probeGoogleJson.ok, true);
      assert.equal(probeGoogleJson.probe.state, "ready");
      const googleRequests = seen.filter(({ path }) => path === "/v1beta/decisions").slice(googleRequestsBeforeProbe);
      assert.equal(googleRequests.length, 1);
      assert.equal(googleRequests[0]?.googKey, apiKey);

      // 3) Negative CLI path: decisions-http without --base-url rejected cleanly via daemon RPC
      const badHttp = await runCliJson(
        [
          "provider",
          "create",
          "--type",
          "decisions",
          "--vendor",
          "decisions-http",
          "--id",
          "cli-bad-http",
          "--name",
          "Missing URL",
          "--model",
          "decider-1",
          "--api-key-file",
          apiKeyFile,
        ],
        cliEnv,
      );
      assert.notEqual(badHttp.status, 0);
      assert.match(badHttp.stdout + badHttp.stderr, /invalid_base_url/u);
    });
  });
});

// --- Consolidated from decision-review-independence.integration.test.ts ---
describe("decision-review-independence", () => {
  const cases = createDecisionReviewIndependenceCases();
  test("an independent approved review lets the proposal owner accept the current Decision cut", cases.case0);
  test("Decision scope authorization and human approval govern judgment and review disposition", cases.case1);
  test("Human approval preserves the proposing executor and survives a cold read", cases.case2);
  test("a direct human can adjudicate without recording a separate approval", cases.case3);
  test("retry completes the awaits write after the review write response is interrupted", cases.case4);
  test("the in-progress agenda row names each running reviewer and the findings its review recorded", cases.case5);
  test("a person's ask on the proposal owner survives the review changes being resolved", cases.case6);
  describe("decision-review-packet-file", () => {
    test("respond-review and override-review read their packet from --from-file like review does", cases.case7);
    test("decision review registers the finding category required by its dispatch mission", cases.case8);
  });
  describe("decision-review-person-witness", () => {
    test(
      "a from-file changes_requested review and its response resolve the proposal owner as an awaits target",
      cases.case9,
    );
    test("an invalid respond-review packet names its own field instead of a missing finding", cases.case10);
  });
});
