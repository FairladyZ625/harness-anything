import type { OntologyPolicyDeclaration } from "./ontology-source.ts";

/** Resource lifetime belongs to the host; writer epochs and domain admission remain unchanged. */
export const writerLifecyclePolicy = {
  id: "writer-idle-retirement",
  ownerRef: "host",
  unit: "milliseconds / indexed rows / pending requests",
  bounds:
    "Retire after 30000ms without admitted work; inspect one active dispatch row; cap the young generation at 8 MiB without capping the old generation; admit at most 64 unsettled requests including dispatched preparation and one exclusive database write turn; bound default RepoCellProxy writes and staged write slots at 60000ms.",
  defaultValue: { idleTimeoutMs: 30_000, activeProbeLimit: 1, maxYoungGenerationSizeMb: 8, queueLimit: 64 },
  version: 1,
  scope: "daemon process repository writer lifecycle",
  reason:
    "Retain the recent active write working set and all background owners; release idle isolates while the host retains its repository lock and writer epoch.",
  fixtures: [
    "packages/daemon/test/writer-supervisor-idle.test.ts",
    "packages/daemon/test/writer-supervisor-memory.integration.test.ts",
    "packages/daemon/test/writer-syncrep-admission.test.ts",
    "packages/daemon/test/daemon-syncrep-routing.integration.test.ts",
    "packages/daemon/test/repo-cell-proxy-timeout-and-fleet-signal.test.ts",
  ],
  sources: [
    {
      candidateId:
        "policy:packages/kernel:packages/kernel/src/domain/writer-lifecycle-policy.ts#writerLifecyclePolicy.defaultValue.idleTimeoutMs:f8b2424845a33c0065288aff43880e78",
      route: "daemon:bin",
    },
    {
      candidateId:
        "policy:packages/kernel:packages/kernel/src/domain/writer-lifecycle-policy.ts#writerLifecyclePolicy.defaultValue.activeProbeLimit:b08728d69483af7cc532562c05460881",
      route: "daemon:bin",
    },
    {
      candidateId:
        "policy:packages/kernel:packages/kernel/src/domain/writer-lifecycle-policy.ts#writerLifecyclePolicy.defaultValue.queueLimit:4d7faaaf2caf75e6a2cc456d9d240666",
      route: "daemon:bin",
    },
    {
      candidateId:
        "policy:packages/daemon:packages/daemon/src/daemon-host/repo-cell-proxy.ts#DEFAULT_WRITER_REQUEST_TIMEOUT_MS:39712a16ca62474100461b7074d6f3b4",
      route: "writerLifecyclePolicy",
    },
    {
      candidateId:
        "policy:packages/daemon:packages/daemon/src/daemon-host/repo-orchestration-host.ts#connectRepoWriterHost.startRepoWriterWorker.handleRequest.retainAuthorization.released:c634ea4f4d8960a8ac39fbdbce66e15c",
      route: "writerLifecyclePolicy",
    },
    {
      candidateId:
        "policy:packages/daemon:packages/daemon/src/daemon-host/writer-supervisor.ts#openWriterSupervisor.restartAttempt:4236c9df89dea3d0ad7b4f484ddc3e0d",
      route: "writerLifecyclePolicy",
    },
    {
      candidateId:
        "policy:packages/daemon:packages/daemon/src/daemon-host/writer-supervisor.ts#openWriterSupervisor.startWriterWorker:bc703d8da08ba38c2a8af202bcca6814",
      route: "writerLifecyclePolicy",
    },
    {
      candidateId:
        "policy:packages/daemon:packages/daemon/src/daemon-host/writer-supervisor.ts#statusWithCurrentRetryElapsed:fadb527a4770a02b0d2941f836b808ac",
      route: "writerLifecyclePolicy",
    },
  ],
} as const satisfies OntologyPolicyDeclaration;
