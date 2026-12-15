// harness-test-tier: integration
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test, { describe } from "node:test";
import {
  buildStateStoreIndex,
  checkDaemonProjectionFreshness,
  checkGuiAdapterInvariants,
  checkKernelVocabularyBijection,
  checkExternalOwnership,
  checkInlineFieldCoverage,
  checkOwnerStoreAgreement,
  checkRegisterShape,
  checkStatusVocabularyCoverage,
  checkViewLocalDeclarations,
  collectStatusDeclarationSites,
  collectStatusVocabularyFindings,
  hasPersistentWrite,
  isAnchorImportedElsewhere,
  STATUS_DECLARATION_SUFFIX,
} from "./check-status-vocabulary.mjs";
import {
  statusVocabularyBaseline,
  statusVocabularyUnownedRegister,
} from "./gate-allowlists/status-vocabulary-baseline.mjs";
import { listWorktreeFiles } from "./gates/git.mjs";
import { entityKindContracts } from "../packages/kernel/src/domain/entity-kind-registry.ts";
import { createCheckPackagePolicyCases } from "./fixtures/check-status-vocabulary.package-policy.cases.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");
const GUI_MODEL = "packages/gui/src/renderer/model/types.ts";
const GUI_ADAPTER = "packages/gui/src/renderer/triadic-data.ts";
const DAEMON_PROTOCOL = "packages/daemon/src/daemon-host/protocol/daemon-protocol-vocabulary.ts";

const register = await import(new URL("../packages/kernel/src/domain/status-vocabulary.ts", import.meta.url));
const realDecisionModule = await import(
  new URL("../packages/kernel/src/domain/decision-event-types.ts", import.meta.url)
);
const realModules = new Map();
for (const vocabulary of register.statusVocabularies) {
  if (!vocabulary.module.startsWith("packages/kernel/src/domain/") || vocabulary.anchor.startsWith("#")) continue;
  if (!realModules.has(vocabulary.module)) {
    realModules.set(vocabulary.module, await import(new URL(`../${vocabulary.module}`, import.meta.url)));
  }
}

const SOURCE_FILE = /\.(?:ts|tsx|mts)$/u;
const NON_PRODUCTION = /(?:^|\/)(?:test|tests|fixtures)\//u;
const TEST_FILE = /\.(?:test|spec|vitest)\.[cm]?tsx?$/u;

function packageSources() {
  const sources = new Map();
  for (const rawRel of listWorktreeFiles(repoRoot, ["packages"])) {
    const rel = rawRel.replaceAll("\\", "/");
    if (!SOURCE_FILE.test(rel) || NON_PRODUCTION.test(rel) || TEST_FILE.test(rel)) continue;
    sources.set(rel, readFileSync(path.join(repoRoot, rel), "utf8").replaceAll("\r\n", "\n"));
  }
  return sources;
}

const sources = packageSources();
const sites = collectStatusDeclarationSites(sources);
const storeIndex = buildStateStoreIndex(entityKindContracts);

// A fixture overrides one or two modules. Re-scan only those and keep the sites
// already collected for the rest of the repository: collecting again from a full
// `new Map([...sources, ...])` re-read all package sources for every fixture, which
// is where this file's minutes went.
function sitesWithModules(overrides) {
  const changed = new Map(overrides);
  return [...sites.filter((site) => !changed.has(site.module)), ...collectStatusDeclarationSites(changed)];
}

function coverageFor(candidateSites, { baseline = statusVocabularyBaseline, candidateRegister = register } = {}) {
  return checkStatusVocabularyCoverage(candidateRegister, candidateSites, [], {
    baseline,
  });
}

function emptyRegister() {
  return { statusVocabularies: [], statusWordRegister: [] };
}

test("the repository passes every judgment the gate assembles", () => {
  // `main` calls this same function, so a check missing from the gate wiring fails
  // here instead of passing both the gate and its test. The CLI entry point itself
  // is exercised by the boundaries job's `npm run harness:check-status-vocabulary`.
  assert.deepEqual(
    collectStatusVocabularyFindings({
      register,
      sourcesByFile: sources,
      sites,
      storeIndex,
      kernelModules: realModules,
    }),
    [],
  );
});

test("the scan root covers every package, not only kernel domain and three mirror files", () => {
  // Each of these packages was outside the old scan roots.
  for (const [module, body] of [
    ["packages/storage/src/rogue.ts", 'export type StoreState = "before" | "after";\n'],
    ["packages/preset/src/rogue.ts", 'export type PresetPhase = "one" | "two";\n'],
    ["packages/gui/src/renderer/rogue.ts", 'export type WidgetStatus = "up" | "down";\n'],
    ["packages/daemon/src/daemon-host/fleet/rogue.ts", 'export type PeerState = "up" | "down";\n'],
    ["packages/cli/src/rogue.ts", 'export type CliState = "up" | "down";\n'],
  ]) {
    const findings = coverageFor(sitesWithModules([[module, body]]));
    assert.ok(
      findings.some((finding) => finding.includes(`${module}#`) && finding.includes("unregistered")),
      `${module}: ${findings.join("\n")}`,
    );
  }
});

test("bypass fixture: a new unregistered status vocabulary is refused", () => {
  // Simulates a regression that introduces a brand-new status word family in the
  // kernel domain without registering it: the ratchet must refuse (no allowlist).
  const findings = coverageFor(
    sitesWithModules([
      [
        "packages/kernel/src/domain/timewarp.ts",
        'export const timewarpStates = ["before", "during", "afterlife"] as const;\n',
      ],
    ]),
  );
  assert.ok(
    findings.some((finding) => finding.includes("timewarp.ts#timewarpStates") && finding.includes("unregistered")),
    findings.join("\n"),
  );
});

// Prettier's canonical multi-line union leads with a pipe, which the site pattern
// did not accept. Both directions were affected; only one of them was loud.
test("bypass fixture: an unregistered status vocabulary in prettier's multi-line union form is still refused", () => {
  // This is the silent half. A site the pattern cannot see is never collected, so
  // the unregistered-vocabulary finding cannot fire on it — the ratchet would let a
  // brand-new unregistered vocabulary through with nothing going red anywhere.
  const findings = coverageFor(
    sitesWithModules([
      [
        "packages/kernel/src/domain/timewarp.ts",
        'export type TimewarpStatus =\n  | "before"\n  | "during"\n  | "afterlife";\n',
      ],
    ]),
  );
  assert.ok(
    findings.some((finding) => finding.includes("timewarp.ts#TimewarpStatus") && finding.includes("unregistered")),
    findings.join("\n"),
  );
});

test("a registered anchor reformatted into prettier's multi-line union form still counts as existing", () => {
  // This is the loud half: reformatting a registered declaration must not report it
  // as deleted. RuntimeSessionSemanticState is a real registered anchor, and this is
  // the exact shape prettier produced for it.
  assert.ok(sources.get("packages/kernel/src/domain/agent-runtime.ts")?.includes("RuntimeSessionSemanticState"));
  assert.ok(
    sites.some((site) => site.anchor === "RuntimeSessionSemanticState"),
    "the anchored type must be collected as a site in whatever form the repository currently holds it",
  );
  assert.deepEqual(
    checkStatusVocabularyCoverage(register, sites, [], { baseline: statusVocabularyBaseline }).filter((finding) =>
      finding.includes("RuntimeSessionSemanticState"),
    ),
    [],
  );
});

test("bypass fixture: a kernel vocabulary gaining an unregistered word is refused", () => {
  const drifted = new Map([
    [
      "packages/kernel/src/domain/decision-event-types.ts",
      {
        ...realDecisionModule,
        decisionStates: [...realDecisionModule.decisionStates, "reconsidered"],
      },
    ],
  ]);
  const findings = checkKernelVocabularyBijection(register, drifted, sites);
  assert.ok(
    findings.some((finding) => finding.includes("reconsidered")),
    findings.join("\n"),
  );
});

test("bypass fixture: a daemon vocabulary drifting from its registered words is refused", () => {
  const daemonProtocol = (sources.get(DAEMON_PROTOCOL) ?? "").replace(
    'export const dispatchAttemptPhaseWords = ["starting", "running", "settling", "closed"] as const;',
    'export const dispatchAttemptPhaseWords = ["starting", "running", "settling", "closed", "paused"] as const;',
  );
  const findings = coverageFor(sitesWithModules([[DAEMON_PROTOCOL, daemonProtocol]]));
  assert.ok(
    findings.some((finding) => finding.includes("dispatchAttemptPhaseWords") && finding.includes("drift")),
    findings.join("\n"),
  );
});

test("bypass fixture: re-introducing an inline literal union in a retired daemon module is refused", () => {
  const findings = coverageFor(
    sitesWithModules([
      [
        "packages/daemon/src/daemon-host/dispatch-activity.ts",
        'export type DispatchActivityStatus = "thinking" | "tool" | "waiting" | "silent" | "stalled" | "unknown" | "paused";\n',
      ],
    ]),
  );
  assert.ok(
    findings.some(
      (finding) => finding.includes("dispatch-activity.ts#DispatchActivityStatus") && finding.includes("unregistered"),
    ),
    findings.join("\n"),
  );
});

test("bypass fixture: the GUI decision mirror losing a kernel word is refused", () => {
  // This is the slice-5 defect shape itself: the kernel vocabulary has a word the
  // mirror does not know (superseded), which used to display as awaiting approval.
  const guiModel = (sources.get(GUI_MODEL) ?? "").replace(/  \| "superseded"\r?\n/u, "");
  const findings = checkStatusVocabularyCoverage(register, sitesWithModules([[GUI_MODEL, guiModel]]), [], {
    baseline: statusVocabularyBaseline,
  });
  assert.ok(
    findings.some((finding) => finding.includes("DecisionState") && finding.includes("superseded")),
    findings.join("\n"),
  );
});

test("bypass fixture: smoothing an unknown decision state into a neighbour is refused", () => {
  const regressed = 'function decisionState(value: string): DecisionState { return "proposed"; }';
  const findings = checkGuiAdapterInvariants(
    register,
    new Map([
      [GUI_MODEL, sources.get(GUI_MODEL)],
      [GUI_ADAPTER, regressed],
    ]),
  );
  assert.ok(
    findings.some((finding) => finding.includes('must map unrecognised states to "unknown"')),
    findings.join("\n"),
  );
});

test("bypass fixture: BOARD_COLUMNS drifting from SnapshotStatus is refused", () => {
  const guiModel = (sources.get(GUI_MODEL) ?? "").replace('  "archived",\n', "");
  const findings = checkGuiAdapterInvariants(register, new Map([[GUI_MODEL, guiModel]]));
  assert.ok(
    findings.some((finding) => finding.includes("BOARD_COLUMNS") && finding.includes("SnapshotStatus")),
    findings.join("\n"),
  );
});

test("bypass fixture: a stale generated daemon projection is refused", () => {
  const daemonText = (sources.get(DAEMON_PROTOCOL) ?? "").replace('  "superseded",\n', "");
  const findings = checkDaemonProjectionFreshness(register, new Map([[DAEMON_PROTOCOL, daemonText]]));
  assert.ok(
    findings.some((finding) => finding.includes("Generated daemon status vocabulary is stale")),
    findings.join("\n"),
  );
});

test("bypass fixture: a daemon wire mirror drifting from the kernel vocabulary is refused", () => {
  const findings = coverageFor(
    sitesWithModules([[DAEMON_PROTOCOL, (sources.get(DAEMON_PROTOCOL) ?? "").replace('  "superseded",\n', "")]]),
  );
  assert.ok(
    findings.some((finding) => finding.includes("decisionStateWords") && finding.includes("drift")),
    findings.join("\n"),
  );
});

test("bypass fixture: a new daemon wire mirror const is refused", () => {
  const findings = coverageFor(
    sitesWithModules([
      [
        DAEMON_PROTOCOL,
        `${sources.get(DAEMON_PROTOCOL)}\nexport const timewarpPhaseWords = ["before", "after"] as const;\n`,
      ],
    ]),
  );
  assert.ok(
    findings.some((finding) => finding.includes("timewarpPhaseWords") && finding.includes("unregistered")),
    findings.join("\n"),
  );
});

test("bypass fixture: a divergent register row without a resolution is refused", () => {
  const shapeless = {
    ...register,
    statusWordRegister: [
      ...register.statusWordRegister,
      { word: "limbo", entity: "Task", field: "status", meaning: "Somewhere else.", divergence: "divergent" },
    ],
  };
  const findings = checkRegisterShape(shapeless);
  assert.ok(
    findings.some((finding) => finding.includes("divergent word limbo|Task|status must carry a resolution")),
    findings.join("\n"),
  );
});

test("declaration suffix pattern keeps matching the vocabulary families", () => {
  for (const name of [
    "domainStatuses",
    "executionStates",
    "leasePhases",
    "packageDispositions",
    "reviewVerdicts",
    "writeReceiptOutcomes",
    "runtimeLivenessStates",
    "closeoutReadinesses",
    "PlanReadiness",
  ]) {
    assert.ok(STATUS_DECLARATION_SUFFIX.test(name), name);
  }
  assert.equal(STATUS_DECLARATION_SUFFIX.test("taskClasses"), false);
  assert.equal(STATUS_DECLARATION_SUFFIX.test("factMemoryTags"), false);
});

test("bypass fixture: a new inline kernel status union is refused", () => {
  const findings = checkInlineFieldCoverage(
    register,
    sitesWithModules([
      ["packages/kernel/src/domain/review-probe.ts", 'export interface Probe { readonly status: "up" | "down"; }\n'],
    ]),
    [],
    { baseline: statusVocabularyBaseline },
  );
  assert.ok(
    findings.some((finding) => finding.includes("review-probe.ts##Probe.status") && finding.includes("unregistered")),
    findings.join("\n"),
  );
});

test("bypass fixture: an unregistered authored-document inline readiness union is refused", () => {
  const findings = checkInlineFieldCoverage(
    register,
    sitesWithModules([
      [
        "packages/daemon/src/daemon-host/fleet/edge-doc-readiness.ts",
        'export interface EdgeDocReadiness { readonly readinessState: "ready" | "awaiting_center"; }\n',
      ],
    ]),
    [],
    { baseline: statusVocabularyBaseline },
  );
  assert.ok(
    findings.some(
      (finding) =>
        finding.includes("edge-doc-readiness.ts##EdgeDocReadiness.readinessState") &&
        finding.includes("awaiting_center"),
    ),
    findings.join("\n"),
  );
});

test("bypass fixture: an external register row without an ownership form is refused", () => {
  const module = "packages/daemon/src/review-probe.ts";
  const row = {
    id: "probe.state",
    entity: "Probe",
    field: "state",
    module,
    anchor: "ProbeState",
    words: ["up", "down"],
  };
  const candidate = {
    statusVocabularies: [...register.statusVocabularies, row],
    statusWordRegister: [
      ...register.statusWordRegister,
      ...row.words.map((word) => ({
        word,
        entity: "Probe",
        field: "state",
        meaning: `The probe is ${word}.`,
        divergence: "entity-scoped",
      })),
    ],
  };
  const findings = checkExternalOwnership(candidate, statusVocabularyUnownedRegister);
  assert.ok(
    findings.some((finding) => finding.includes("probe.state") && finding.includes("must declare mirrorOf")),
    findings.join("\n"),
  );
});

test("unowned-register baseline: owning a frozen external row makes the entry stale", () => {
  const vocabulary = {
    id: "probe.state",
    module: "packages/daemon/src/probe.ts",
    words: ["ready", "pending"],
  };
  const owned = {
    statusVocabularies: [{ ...vocabulary, ownerStore: "document.events" }],
  };
  const findings = checkExternalOwnership(owned, [vocabulary]);
  assert.ok(
    findings.some((finding) => finding.includes("probe.state") && finding.includes("now owned")),
    findings.join("\n"),
  );
});

test("bypass fixture: Freshness and Availability families are scanned", () => {
  const module = "packages/daemon/src/review-probe.ts";
  for (const [name, body] of [
    ["PeerFreshness", 'export type PeerFreshness = "fresh" | "stale";\n'],
    ["PeerAvailability", 'export type PeerAvailability = "up" | "down";\n'],
  ]) {
    const findings = coverageFor(sitesWithModules([[module, body]]));
    assert.ok(
      findings.some((finding) => finding.includes(`${module}#${name}`) && finding.includes("unregistered")),
      `${name}: ${findings.join("\n")}`,
    );
  }
});

test("bypass fixture: a single-quoted status union is scanned", () => {
  const module = "packages/daemon/src/review-probe.ts";
  const findings = coverageFor(sitesWithModules([[module, "export type PeerState = 'up' | 'down';\n"]]));
  assert.ok(
    findings.some((finding) => finding.includes(`${module}#PeerState`) && finding.includes("unregistered")),
    findings.join("\n"),
  );
});

test("bypass fixture: a status-word const alias is resolved and refused when unregistered", () => {
  const wire = "packages/daemon/src/daemon-host/protocol/daemon-protocol-vocabulary.ts";
  const findings = coverageFor(
    sitesWithModules([[wire, `${sources.get(wire)}\nexport const timewarpStateWords = taskStatusWords;\n`]]),
  );
  assert.ok(
    findings.some((finding) => finding.includes("timewarpStateWords") && finding.includes("unregistered")),
    findings.join("\n"),
  );
});

test("bypass fixture: a status-word const alias with an unknown target is refused", () => {
  const wire = "packages/daemon/src/daemon-host/protocol/daemon-protocol-vocabulary.ts";
  const findings = coverageFor(
    sitesWithModules([[wire, `${sources.get(wire)}\nexport const timewarpStateWords = missingStates;\n`]]),
  );
  assert.ok(
    findings.some(
      (finding) => finding.includes("missingStates") && finding.includes("no unique registered vocabulary"),
    ),
    findings.join("\n"),
  );
});

// dec_499E4E98A3D4754132B3BCA1E6 CH1: the wizard's local phase union is registered
// as view-local instead of being special-cased by file path.

test("view-local positive fixture: the GUI wizard phase is registered and accepted", () => {
  const vocabulary = register.statusVocabularies.find(
    (candidate) =>
      candidate.module === "packages/gui/src/renderer/components/EdgeJoinWizard.tsx" && candidate.anchor === "Phase",
  );
  assert.equal(vocabulary?.scope, "view-local");
  assert.ok(
    sites.some(
      (site) => site.module === vocabulary.module && site.anchor === vocabulary.anchor && site.exported === false,
    ),
  );
  assert.deepEqual(checkViewLocalDeclarations(register, sites, sources), []);
});

test("view-local negative fixture: exporting or importing the view-local type is refused", () => {
  const module = "packages/gui/src/renderer/components/EdgeJoinWizard.tsx";
  const overrides = [
    [module, (sources.get(module) ?? "").replace("type Phase =", "export type Phase =")],
    [
      "packages/gui/src/renderer/rogue-importer.ts",
      'import type { Phase } from "./components/EdgeJoinWizard.tsx";\nexport const phase: Phase = "paste";\n',
    ],
  ];
  const exportedSources = new Map([...sources, ...overrides]);
  assert.equal(isAnchorImportedElsewhere(module, "Phase", exportedSources), true);
  const findings = checkViewLocalDeclarations(register, sitesWithModules(overrides), exportedSources);
  assert.ok(
    findings.some(
      (finding) => finding.includes("EdgeJoinWizard.tsx#Phase") && finding.includes("must not be exported"),
    ),
    findings.join("\n"),
  );
});

test("view-local negative fixture: a local export alias cannot launder the type out of its module", () => {
  const module = "packages/gui/src/renderer/components/EdgeJoinWizard.tsx";
  const overrides = [
    [module, `${sources.get(module)}\nexport type { Phase as WizardPhase };\n`],
    [
      "packages/gui/src/renderer/rogue-importer.ts",
      'import type { WizardPhase } from "./components/EdgeJoinWizard.tsx";\nexport const phase: WizardPhase = "paste";\n',
    ],
  ];
  const aliasedSources = new Map([...sources, ...overrides]);
  assert.equal(
    isAnchorImportedElsewhere(module, "Phase", aliasedSources, { declaredExported: false }),
    true,
    "the exported alias must count as importing the view-local type",
  );
  const findings = checkViewLocalDeclarations(register, sitesWithModules(overrides), aliasedSources);
  assert.ok(
    findings.some(
      (finding) => finding.includes("EdgeJoinWizard.tsx#Phase") && finding.includes("directly or through an alias"),
    ),
    findings.join("\n"),
  );
});

test("view-local negative fixture: an aliased persistent-write import is refused", () => {
  const module = "packages/gui/src/renderer/components/EdgeJoinWizard.tsx";
  const overrides = [
    [
      module,
      `${sources.get(module)}\nimport { writeFileSync as persist } from "node:fs";\npersist("/tmp/phase.json", "paste");\n`,
    ],
  ];
  const aliasedWrite = new Map([...sources, ...overrides]);
  assert.equal(hasPersistentWrite(aliasedWrite.get(module)), true);
  const findings = checkViewLocalDeclarations(register, sitesWithModules(overrides), aliasedWrite);
  assert.ok(
    findings.some((finding) => finding.includes("EdgeJoinWizard.tsx#Phase") && finding.includes("persistent write")),
    findings.join("\n"),
  );
});

test("view-local negative fixture: a file with a persistent write cannot declare a view-local type", () => {
  const module = "packages/gui/src/renderer/components/EdgeJoinWizard.tsx";
  assert.equal(hasPersistentWrite(sources.get(module) ?? ""), false);
  const overrides = [[module, `${sources.get(module)}\nwriteFileSync("/tmp/phase.json", "x");\n`]];
  const writingSources = new Map([...sources, ...overrides]);
  const findings = checkViewLocalDeclarations(register, sitesWithModules(overrides), writingSources);
  assert.ok(
    findings.some((finding) => finding.includes("EdgeJoinWizard.tsx#Phase") && finding.includes("persistent write")),
    findings.join("\n"),
  );
});

test("view-local negative fixture: a non-GUI or non-view-local scope is refused", () => {
  const shapeless = {
    ...register,
    statusVocabularies: [
      ...register.statusVocabularies,
      {
        id: "fake.state",
        entity: "GuiAdapter",
        field: "state",
        module: "packages/daemon/src/fake.ts",
        anchor: "FakeState",
        words: ["up", "down"],
        scope: "view-local",
      },
    ],
  };
  const findings = checkRegisterShape(shapeless);
  assert.ok(
    findings.some((finding) => finding.includes("view-local scope is only for GUI")),
    findings.join("\n"),
  );
});

test("ownerStore positive fixture: authority vocabularies resolve to their declared stores", () => {
  for (const [id, storeId] of [
    ["decision.state", "decision.events"],
    ["relation.state", "relation.events"],
    ["schedule.state", "schedule.events"],
  ]) {
    const vocabulary = register.statusVocabularies.find((candidate) => candidate.id === id);
    assert.equal(vocabulary?.ownerStore, storeId, id);
    assert.equal(storeIndex.byId.has(storeId), true, storeId);
  }
  assert.deepEqual(checkOwnerStoreAgreement(register, storeIndex.byId), []);
});

test("ownerStore negative fixture: an unknown store id is refused", () => {
  const shapeless = {
    ...register,
    statusVocabularies: register.statusVocabularies.map((vocabulary) =>
      vocabulary.id === "decision.state" ? { ...vocabulary, ownerStore: "rogue.events" } : vocabulary,
    ),
  };
  const findings = checkOwnerStoreAgreement(shapeless, storeIndex.byId);
  assert.ok(
    findings.some((finding) => finding.includes("decision.state") && finding.includes("does not resolve")),
    findings.join("\n"),
  );
});

test("ownerStore negative fixture: a store that does not list the vocabulary is refused", () => {
  const shapeless = {
    ...register,
    statusVocabularies: register.statusVocabularies.map((vocabulary) =>
      vocabulary.id === "decision.state" ? { ...vocabulary, ownerStore: "task.task-events" } : vocabulary,
    ),
  };
  const findings = checkOwnerStoreAgreement(shapeless, storeIndex.byId);
  assert.ok(
    findings.some((finding) => finding.includes("does not list this vocabulary")),
    findings.join("\n"),
  );
});

test("ownerStore negative fixture: a store vocabulary row without the back-reference is refused", () => {
  const shapeless = {
    ...register,
    statusVocabularies: register.statusVocabularies.map((vocabulary) =>
      vocabulary.id === "decision.state" ? { ...vocabulary, ownerStore: undefined } : vocabulary,
    ),
  };
  const findings = checkOwnerStoreAgreement(shapeless, storeIndex.byId);
  assert.ok(
    findings.some((finding) => finding.includes("decision.events lists decision.state")),
    findings.join("\n"),
  );
});

test("baseline: an unregistered declaration outside the baseline is refused", () => {
  const synthetic = [{ module: "packages/x/src/a.ts", anchor: "RogueState", kind: "type", words: ["a", "b"] }];
  const findings = checkStatusVocabularyCoverage(emptyRegister(), synthetic, [], { baseline: [] });
  assert.ok(findings.some((finding) => finding.includes("a.ts#RogueState") && finding.includes("unregistered")));
});

test("baseline: a frozen declaration keeps its words", () => {
  const synthetic = [{ module: "packages/x/src/a.ts", anchor: "FrozenState", kind: "type", words: ["a", "b"] }];
  assert.deepEqual(
    checkStatusVocabularyCoverage(emptyRegister(), synthetic, [], {
      baseline: [{ key: "packages/x/src/a.ts#FrozenState", words: ["a", "b"] }],
    }),
    [],
  );
});

test("baseline: a frozen declaration gaining a word is refused", () => {
  const synthetic = [{ module: "packages/x/src/a.ts", anchor: "FrozenState", kind: "type", words: ["a", "b", "c"] }];
  const findings = checkStatusVocabularyCoverage(emptyRegister(), synthetic, [], {
    baseline: [{ key: "packages/x/src/a.ts#FrozenState", words: ["a", "b"] }],
  });
  assert.ok(
    findings.some((finding) => finding.includes("drifted from the frozen baseline")),
    findings.join("\n"),
  );
});

test("baseline: a stale entry is refused", () => {
  const findings = checkStatusVocabularyCoverage(emptyRegister(), [], [], {
    baseline: [{ key: "packages/x/src/gone.ts#GoneState", words: ["a"] }],
  });
  assert.ok(
    findings.some((finding) => finding.includes("stale status-vocabulary baseline entry")),
    findings.join("\n"),
  );
});

test("baseline: a baseline entry that has been registered must be deleted", () => {
  const synthetic = [{ module: "packages/x/src/a.ts", anchor: "OwnedState", kind: "type", words: ["a"] }];
  const candidateRegister = {
    statusVocabularies: [
      {
        id: "x.state",
        entity: "GuiAdapter",
        field: "state",
        module: "packages/x/src/a.ts",
        anchor: "OwnedState",
        words: ["a"],
        ownerStore: "x.events",
      },
    ],
    statusWordRegister: [],
  };
  const findings = checkStatusVocabularyCoverage(candidateRegister, synthetic, [], {
    baseline: [{ key: "packages/x/src/a.ts#OwnedState", words: ["a"] }],
  });
  assert.ok(findings.some((finding) => finding.includes("is now registered — delete the baseline entry")));
});

test("baseline: duplicate entries are refused", () => {
  const findings = checkStatusVocabularyCoverage(emptyRegister(), [], [], {
    baseline: [
      { key: "packages/x/src/a.ts#AState", words: ["a"] },
      { key: "packages/x/src/a.ts#AState", words: ["a"] },
    ],
  });
  assert.ok(findings.some((finding) => finding.includes("duplicate status-vocabulary baseline entry")));
});

test("register shape: a row carrying two ownership forms is refused", () => {
  const shapeless = {
    ...register,
    statusVocabularies: [
      ...register.statusVocabularies,
      {
        id: "fake.state",
        entity: "GuiAdapter",
        field: "state",
        module: "packages/gui/src/fake.ts",
        anchor: "FakeState",
        words: ["up"],
        mirrorOf: "task.status",
        scope: "view-local",
      },
    ],
  };
  const findings = checkRegisterShape(shapeless);
  assert.ok(
    findings.some((finding) => finding.includes("at most one ownership form")),
    findings.join("\n"),
  );
});

test("registered inline anchors still have to declare their registered words", () => {
  const module = "packages/kernel/src/domain/agent-runtime.ts";
  const overrides = [
    [
      module,
      (sources.get(module) ?? "").replace(
        'readonly fallbackState?: "scheduled" | "exhausted" | null',
        'readonly fallbackState?: "scheduled" | null',
      ),
    ],
  ];
  const findings = checkInlineFieldCoverage(register, sitesWithModules(overrides), [], {
    baseline: statusVocabularyBaseline,
  });
  assert.ok(
    findings.some(
      (finding) => finding.includes("runtime-session.fallbackState") && finding.includes("no longer declares"),
    ),
    findings.join("\n"),
  );
});

// dec_6B912A63D279A922FA1288536D CH2: authored-document words outside the kernel are
// now covered by the generic scan; the old token-family/path special case is gone.
test("authored-document vocabularies are covered by the generic scan", () => {
  const expected = [
    "packages/kernel/src/domain/authored-document-status.ts#docCandidateStates",
    "packages/kernel/src/domain/authored-document-status.ts#projectedDocumentSyncStates",
    "packages/kernel/src/domain/authored-document-status.ts#observedDocumentSyncStates",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-results.ts##syncState",
  ];
  for (const key of expected) {
    const [module, anchor] = key.split("#", 2);
    const realAnchor = key.endsWith("##syncState") ? "#syncState" : anchor;
    assert.ok(
      register.statusVocabularies.some(
        (vocabulary) => vocabulary.module === module && vocabulary.anchor === realAnchor,
      ),
      key,
    );
  }
  assert.deepEqual(
    checkStatusVocabularyCoverage(register, sites, [], { baseline: statusVocabularyBaseline }).filter((finding) =>
      expected.some((key) => finding.includes(key.replace("##", "#"))),
    ),
    [],
  );
  const rogue = [
    [
      "packages/daemon/src/daemon-host/fleet/edge-doc-candidate.ts",
      'export type EdgeDocCandidateState = "clean" | "candidate_v2";\n',
    ],
  ];
  assert.ok(
    coverageFor(sitesWithModules(rogue)).some((finding) =>
      finding.includes("edge-doc-candidate.ts#EdgeDocCandidateState"),
    ),
  );
});

test("the deleted fixed-file and authored-document special cases cannot reappear", async () => {
  const gate = await import("./check-status-vocabulary.mjs");
  for (const removed of [
    "checkGuiMirrorAgreement",
    "checkDaemonMirrorAgreement",
    "checkKernelDeclarationCoverage",
    "collectKernelDeclarationSites",
    "collectAuthoredDocumentVocabularySites",
    "checkAuthoredDocumentVocabularyCoverage",
    "isAuthoredDocumentVocabulary",
    "AUTHORED_DOCUMENT_SCOPES",
  ]) {
    assert.equal(removed in gate, false, `${removed} must stay deleted`);
  }
  const source = readFileSync(path.join(repoRoot, "tools/check-status-vocabulary.mjs"), "utf8");
  for (const removed of ["GUI_MODEL", "DAEMON_PROTOCOL", "AUTHORED_DOCUMENT"]) {
    assert.equal(source.includes(removed), false, `${removed} must not come back as a fixed-file special case`);
  }
});

// dec_499E4E98A3D4754132B3BCA1E6: slice 6 retires every non-daemon exemption.
test("only daemon declarations remain in the status vocabulary baseline", () => {
  assert.deepEqual(
    statusVocabularyBaseline.filter(({ key }) => !key.startsWith("packages/daemon/")),
    [],
  );
});

// dec_499E4E98A3D4754132B3BCA1E6: daemon batches 3+4 retire their declaration debt.
test("fleet/access and repository/document/operations have no status vocabulary debt", () => {
  const retiredModules = new Set([
    "packages/daemon/src/daemon-host/access-admin-service.ts",
    "packages/daemon/src/daemon-host/daemon-host-types.ts",
    "packages/daemon/src/daemon-host/daemon-operation.ts",
    "packages/daemon/src/daemon-host/decision-annotations.ts",
    "packages/daemon/src/daemon-host/decision-incident-action.ts",
    "packages/daemon/src/daemon-host/decision-incident-receipt.ts",
    "packages/application/src/commands/decision-surface-actions.ts",
    "packages/daemon/src/daemon-host/doc-sync-publication.ts",
    "packages/application/src/commands/entity-action-catalog-receipts.ts",
    "packages/daemon/src/daemon-host/entity-content-read.ts",
    "packages/daemon/src/daemon-host/entity-locator-read.ts",
    "packages/daemon/src/daemon-host/fleet-edge-mirror.ts",
    "packages/daemon/src/daemon-host/fleet-edge-runtime.ts",
    "packages/daemon/src/daemon-host/fleet/edge-join-client.ts",
    "packages/daemon/src/fleet-sync/fleet/edge-join-ssh-tunnel.ts",
    "packages/daemon/src/daemon-host/fleet/edge-join.ts",
    "packages/daemon/src/daemon-host/fleet/fleet-overview-read.ts",
    "packages/daemon/src/daemon-host/fleet/replica-status.ts",
    "packages/daemon/src/daemon-host/observe-jsonl-tail.ts",
    "packages/daemon/src/daemon-host/observe-tail.ts",
    "packages/daemon/src/daemon-host/repo-bootstrap.ts",
    "packages/daemon/src/daemon-host/repo-cell-doctor.ts",
    "packages/daemon/src/daemon-host/repo-cell-status.ts",
    "packages/daemon/src/daemon-host/repo-cell-task-create.ts",
    "packages/daemon/src/daemon-host/repo-cell-task-query.ts",
    "packages/daemon/src/daemon-host/repo-cell-types.ts",
    "packages/daemon/src/daemon-host/repo-cell.ts",
    "packages/daemon/src/daemon-host/repo-local-root-residue.ts",
    "packages/daemon/src/daemon-host/repo-writer-protocol.ts",
    "packages/daemon/src/daemon-host/review-prompt-guidance.ts",
    "packages/daemon/src/runtime-engine/skill-eval-runner.ts",
    "packages/daemon/src/daemon-host/task-risk-tier.ts",
    "packages/daemon/src/daemon-host/task-worktree-legacy-rename.ts",
    "packages/daemon/src/daemon-host/terminal-host.ts",
    "packages/application/src/queries/work-briefs-read.ts",
    "packages/application/src/queries/work-topology-read.ts",
    "packages/daemon/src/daemon-host/workspace-link-integrity.ts",
    "packages/application/src/queries/workspace-scope-read.ts",
  ]);
  assert.deepEqual(
    statusVocabularyBaseline.filter(({ key }) => retiredModules.has(key.split("#")[0])),
    [],
  );
  assert.deepEqual(
    statusVocabularyUnownedRegister.filter(({ id }) => /^(?:docCandidate|documentReplica)\./u.test(id)),
    [],
  );
});

// dec_499E4E98A3D4754132B3BCA1E6/CH1: daemon batch 2 retires protocol/gui/home declaration debt.
test("daemon protocol/gui/home modules have no status vocabulary debt", () => {
  const retiredModules = new Set([
    "packages/daemon/src/daemon-host/gui-s3-control.ts",
    "packages/daemon/src/daemon-host/home/home-overview-types.ts",
    "packages/daemon/src/daemon-host/protocol/artifacts-contract.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-results.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-task-delivery-diff.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-validate-results.ts",
    "packages/daemon/src/daemon-host/protocol/daemon-status-contract.ts",
    "packages/daemon/src/daemon-host/protocol/schedule-runs-contract.ts",
    "packages/daemon/src/daemon-host/protocol/schedules-contract.ts",
    "packages/daemon/src/daemon-host/protocol/task-dispatch-contract.ts",
  ]);
  assert.deepEqual(
    statusVocabularyBaseline.filter(({ key }) => retiredModules.has(key.split("#")[0])),
    [],
  );
});

// dec_499E4E98A3D4754132B3BCA1E6/CH1: slice 10 retires the remaining daemon batch 1 baseline;
// both historical allowlists remain permanently empty across the repository.
test("status vocabulary baseline and unowned register are permanently empty", () => {
  assert.deepEqual(statusVocabularyBaseline, []);
  assert.deepEqual(statusVocabularyUnownedRegister, []);
});

// --- Wave 15 consolidated suites ---
describe("check-package-policy", () => {
  const cases = createCheckPackagePolicyCases();
  test("package policy accepts the approved CLI and daemon npm publish set", cases.case0);
  test("package policy accepts a daemon that remains private", cases.case1);
  test("package policy derives a newly public workspace from its manifest instead of a second list", cases.case2);
  test("package policy keeps a private workspace out of the npm publish set", cases.case3);
  test("package policy rejects a public workspace that depends on a private workspace", cases.case4);
  test("package policy accepts GUI in the approved npm publish set", cases.case5);
  test("package policy rejects a public GUI without publish metadata", cases.case6);
  test("package policy rejects a public daemon without its independent bin", cases.case7);
  test("package policy rejects a public workspace without publish metadata", cases.case8);
  test("package policy rejects a public storage workspace whose version drifts", cases.case9);
  test("package policy rejects a package left in exports rewrite state", cases.case10);
});
