import js from "@eslint/js";
import { includeIgnoreFile } from "eslint/config";
import { fileURLToPath } from "node:url";
import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";
import { kernelImportBoundaryKnownDebt } from "./tools/kernel-import-boundary-known-debt.mjs";
import { portPhysicalIoBoundaryKnownDebt } from "./tools/port-physical-io-boundary-known-debt.mjs";
import noSwallowedFailure from "./tools/gates/eslint-rules/no-swallowed-failure.js";
import noManualContractProjection from "./tools/gates/eslint-rules/no-manual-contract-projection.js";
import noWriterBypass from "./tools/gates/eslint-rules/no-writer-bypass.js";
import processPortOnly from "./tools/gates/eslint-rules/process-port-only.js";
import noPollSpin from "./tools/gates/eslint-rules/no-poll-spin.js";
import noAuthorizedCapabilityCast from "./tools/gates/eslint-rules/no-authorized-capability-cast.js";
import { readFileSync } from "node:fs";
import { noSwallowedFailureBaseline } from "./tools/gates/no-swallowed-failure-baseline.mjs";
import { processPortOnlyBaseline } from "./tools/gates/process-port-only-baseline.mjs";

const pollSpinBaseline = JSON.parse(
  readFileSync(new URL("./tools/gate-allowlists/check-poll-spin-boundary.json", import.meta.url), "utf8"),
).entries.exceptions.map((entry) => entry.key);
const fallbackEntries = JSON.parse(
  readFileSync(new URL("./tools/gate-allowlists/check-fallback-boundaries.json", import.meta.url), "utf8"),
).entries;
const fallbackBaseline = fallbackEntries.catchSubstitutions;

const nodeGlobals = Object.fromEntries(
  [
    "AbortController",
    "AbortSignal",
    "Blob",
    "Buffer",
    "ByteLengthQueuingStrategy",
    "CompressionStream",
    "CountQueuingStrategy",
    "CustomEvent",
    "DecompressionStream",
    "Event",
    "EventTarget",
    "File",
    "FormData",
    "Headers",
    "MessageChannel",
    "MessageEvent",
    "MessagePort",
    "ReadableStream",
    "Request",
    "Response",
    "TextDecoder",
    "TextEncoder",
    "TransformStream",
    "URL",
    "URLPattern",
    "URLSearchParams",
    "WritableStream",
    "atob",
    "btoa",
    "clearImmediate",
    "clearInterval",
    "clearTimeout",
    "console",
    "crypto",
    "fetch",
    "global",
    "globalThis",
    "performance",
    "process",
    "queueMicrotask",
    "setImmediate",
    "setInterval",
    "setTimeout",
    "structuredClone",
  ].map((name) => [name, "readonly"]),
);

const kernelDeepImportPattern = {
  group: ["**/kernel/src/**/*", "!**/kernel/src/index.ts", "!**/kernel/src/browser.ts"],
  message: "Import kernel through its public barrel instead of deep src paths.",
};

const crossPackageRelativeSourcePattern = {
  group: ["application", "kernel", "daemon", "preset", "cli"].flatMap((packageName) =>
    Array.from({ length: 6 }, (_, index) => `${"../".repeat(index + 1)}${packageName}/src/**`),
  ),
  message: "Import sibling workspaces through their package names instead of relative source paths.",
};

function noRestrictedKernelImportOptions(allowedPatterns = []) {
  return {
    patterns: [
      {
        ...kernelDeepImportPattern,
        group: [...kernelDeepImportPattern.group, ...allowedPatterns],
      },
    ],
  };
}

function noRestrictedKernelImports(allowedPatterns = []) {
  return ["error", noRestrictedKernelImportOptions(allowedPatterns)];
}

function noRestrictedKernelAndCrossPackageImports(allowedPatterns = []) {
  const kernelOptions = noRestrictedKernelImportOptions(allowedPatterns);
  return ["error", { patterns: [...kernelOptions.patterns, crossPackageRelativeSourcePattern] }];
}

const physicalIoBoundaryMessage =
  "Kernel/application physical I/O must be routed through an explicit port implementation file.";
const physicalIoRestrictedImportPaths = [
  "fs",
  "fs/promises",
  "node:fs",
  "node:fs/promises",
  "child_process",
  "node:child_process",
].map((name) => ({
  name,
  message: physicalIoBoundaryMessage,
}));
const physicalIoSourcePattern = String.raw`^(?:node:)?(?:fs|fs\/promises|child_process)$`;
const physicalIoSyntaxRestrictions = [
  {
    selector: `ImportExpression[source.type='Literal'][source.value=/${physicalIoSourcePattern}/u]`,
    message: physicalIoBoundaryMessage,
  },
  {
    selector: `CallExpression[callee.name='require'][arguments.0.value=/${physicalIoSourcePattern}/u]`,
    message: physicalIoBoundaryMessage,
  },
];
const portPhysicalIoBoundaryKnownDebtFiles = portPhysicalIoBoundaryKnownDebt.map((entry) => entry.file);

function noRestrictedKernelAndPhysicalIoImports() {
  const kernelOptions = noRestrictedKernelImportOptions();
  return [
    "error",
    {
      paths: physicalIoRestrictedImportPaths,
      patterns: [...kernelOptions.patterns, crossPackageRelativeSourcePattern],
    },
  ];
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&");
}

function kernelDeepImportSyntaxRestrictions(allowedTargets = []) {
  const allowedTails = [
    "index\\.ts",
    "browser\\.ts",
    ...allowedTargets.map((target) => escapeRegExp(target.replace(/^packages\/kernel\/src\//u, ""))),
  ];
  const sourcePattern = `kernel\\/src\\/(?!(?:${allowedTails.join("|")})$)`;
  return [
    detachedFinally,
    {
      selector: `ImportDeclaration[source.value=/${sourcePattern}/u]`,
      message: kernelDeepImportPattern.message,
    },
    {
      selector: `ExportNamedDeclaration[source.value=/${sourcePattern}/u]`,
      message: kernelDeepImportPattern.message,
    },
    {
      selector: `ExportAllDeclaration[source.value=/${sourcePattern}/u]`,
      message: kernelDeepImportPattern.message,
    },
    {
      selector: `ImportExpression[source.type='Literal'][source.value=/${sourcePattern}/u]`,
      message: "Dynamic imports must not bypass the kernel public barrel.",
    },
  ];
}

const guiBridgeOnlyMessage = "GUI renderer must consume window.harness bridge only.";
const guiRendererRestrictedImportPaths = ["electron", "@harness-anything/application", "@harness-anything/kernel"].map(
  (name) => ({
    name,
    message: guiBridgeOnlyMessage,
  }),
);
const guiRendererRestrictedImportPatterns = [
  "@harness-anything/application/*",
  "@harness-anything/kernel/*",
  "packages/application/**",
  "packages/kernel/**",
  "**/packages/application/**",
  "**/packages/kernel/**",
  "**/application/**",
  "**/kernel/**",
  "../main/**",
  "../preload/**",
  "**/main/**",
  "**/preload/**",
];
const guiRendererAuthorizationBoundary = {
  group: ["builtin", "keycloak"].flatMap((part) => [
    `@harness-anything/authorization/${part}`,
    `@harness-anything/authorization/${part}/**`,
    `**/authorization/src/${part}/**`,
  ]),
  message: "GUI renderer must use the desktop authorization subpaths.",
};
const guiRendererRestrictedImportSourcePattern = String.raw`(?:^electron$|@harness-anything\/(?:application|kernel)(?:\/|$)|(?:^|\/)(?:packages\/)?(?:application|kernel)(?:\/|$)|(?:^|\/)(?:main|preload)(?:\/|$))`;
const guiIpcRestrictedSyntax = [
  {
    selector: "MemberExpression[object.name='ipcMain'][property.name='handle']",
    message: "Register Harness IPC handlers only in packages/gui/src/main/ipc-handlers.ts.",
  },
  {
    selector: "Identifier[name='ipcRenderer']",
    message: "Use ipcRenderer only in packages/gui/src/preload/electron-preload.ts.",
  },
];
const guiIpcSyntaxWithoutIpcRenderer = guiIpcRestrictedSyntax.filter(
  (entry) => !entry.selector.includes("ipcRenderer"),
);
const guiIpcSyntaxWithoutIpcMainHandle = guiIpcRestrictedSyntax.filter((entry) => !entry.selector.includes("ipcMain"));
const packageImportSyntaxRestrictions = [
  {
    selector: "ImportExpression[source.type='Literal'][source.value=/kernel\\/src\\/(?!index\\.ts$)/u]",
    message: "Dynamic imports must not bypass the kernel public barrel.",
  },
];

// Flat config replaces rule options, so every source override needs the cleanup restriction.
const detachedFinally = {
  selector:
    ':matches(UnaryExpression[operator="void"], ExpressionStatement) > ' +
    ':matches(CallExpression[callee.property.name="finally"], CallExpression[callee.property.value="finally"], ' +
    'ChainExpression[expression.callee.property.name="finally"], ChainExpression[expression.callee.property.value="finally"])',
  message:
    "Discarding finally() can leak a rejected promise. Use promise.then(cleanup, cleanup) for nonthrowing cleanup, await/return the chain, or handle rejection with catch().",
};
const packageSyntaxRestrictions = [...packageImportSyntaxRestrictions, detachedFinally];

// Date rendering belongs to the shared time model; this adds to the GUI restrictions below.
const guiRendererTimeFormatRestrictions = [
  {
    selector: "CallExpression[callee.type='MemberExpression'][callee.property.name=/^toLocale(Date|Time)?String$/]",
    message: "Format renderer dates through model/time.ts; do not format dates at page call sites.",
  },
  {
    selector: "NewExpression[callee.object.name='Intl'][callee.property.name='DateTimeFormat']",
    message: "Create date formatters only in renderer/model/time.ts.",
  },
  {
    selector:
      "CallExpression[callee.type='MemberExpression'][callee.property.name=/^get(UTC)?(FullYear|Month|Date|Day|Hours|Minutes|Seconds|Milliseconds)$/]",
    message: "Derive display dates only in renderer/model/time.ts.",
  },
];

const crossPackageRelativeSourceSyntaxRestrictions = [
  {
    selector: String.raw`ImportExpression[source.type='Literal'][source.value=/^(?:\.\.\/)+(?:application|kernel|daemon|preset|cli)\/src(?:\/|$)/u]`,
    message: crossPackageRelativeSourcePattern.message,
  },
];

const kernelImportKnownDebtOverrides = Object.values(
  Object.groupBy(kernelImportBoundaryKnownDebt, (entry) => entry.file),
).map((entries) => ({
  files: [entries[0].file],
  rules: {
    "no-restricted-imports": "off",
    "no-restricted-syntax": ["error", ...kernelDeepImportSyntaxRestrictions(entries.map((entry) => entry.target))],
  },
}));

export default tseslint.config(
  includeIgnoreFile(fileURLToPath(new URL(".gitignore", import.meta.url)), { gitignoreResolution: true }),
  {
    // Lint-only exclusions; all Git exclusions come from .gitignore above.
    ignores: [".b5-baseline/", "packages/gui/build-resources/", "packages/**/dist-electron/"],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.cjs"],
    languageOptions: {
      ecmaVersion: 2024,
      globals: {
        ...nodeGlobals,
        module: "readonly",
        require: "readonly",
        exports: "readonly",
        __dirname: "readonly",
        __filename: "readonly",
      },
      sourceType: "commonjs",
    },
    rules: {
      "@typescript-eslint/no-require-imports": "off",
    },
  },
  {
    files: ["**/*.{js,mjs,ts,tsx}"],
    languageOptions: {
      ecmaVersion: 2024,
      globals: nodeGlobals,
      sourceType: "module",
    },
    rules: {
      "no-control-regex": "off",
      "no-regex-spaces": "off",
      "no-unused-vars": "off",
      "preserve-caught-error": "off",
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
        },
      ],
    },
  },
  {
    files: ["**/*.{ts,tsx}"],
    rules: {
      "no-undef": "off",
    },
  },
  {
    files: ["packages/*/src/**/*.{ts,tsx,js,mjs}", "tools/gates/**/*.{js,mjs}"],
    plugins: {
      ha: {
        rules: {
          "no-manual-contract-projection": noManualContractProjection,
          "no-writer-bypass": noWriterBypass,
          "no-swallowed-failure": noSwallowedFailure,
          "process-port-only": processPortOnly,
          "no-poll-spin": noPollSpin,
          "no-authorized-capability-cast": noAuthorizedCapabilityCast,
        },
      },
    },
    rules: {
      "ha/no-manual-contract-projection": "error",
      "ha/no-writer-bypass": "error",
      "ha/no-authorized-capability-cast": "error",
      "ha/no-swallowed-failure": [
        "error",
        { baseline: noSwallowedFailureBaseline, substitutionBaseline: fallbackBaseline },
      ],
      "ha/process-port-only": ["error", { baseline: processPortOnlyBaseline }],
      "ha/no-poll-spin": ["error", { baseline: pollSpinBaseline }],
    },
  },
  {
    files: ["packages/**/*.{ts,tsx,js,mjs}"],
    rules: {
      "no-restricted-imports": [...noRestrictedKernelImports()],
      "no-restricted-syntax": ["error", ...packageImportSyntaxRestrictions],
    },
  },
  {
    files: ["packages/*/src/**/*.{ts,tsx,js,mjs}"],
    rules: {
      "no-restricted-syntax": ["error", ...packageSyntaxRestrictions],
    },
  },
  {
    files: ["packages/authorization/src/**/*.{ts,tsx,js,mjs}"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...packageSyntaxRestrictions,
        {
          selector:
            "CallExpression[callee.object.object.name='globalThis'][callee.object.property.name='Math'][callee.property.name='random']",
          message:
            "Use node:crypto CSPRNG (randomInt/randomBytes) instead of globalThis.Math.random() in authorization source.",
        },
      ],
      "no-restricted-properties": [
        "error",
        {
          object: "Math",
          property: "random",
          message: "Use node:crypto CSPRNG (randomInt/randomBytes) instead of Math.random() in authorization source.",
        },
      ],
    },
  },
  {
    files: ["packages/daemon/src/**/*.{ts,tsx,js,mjs}"],
    rules: {
      // schema-closure/derived-contracts 门在无依赖上下文加载 daemon parser 图，不得触到 effect；根 barrel 经 disposition→sqlite-task-projection→session 触到 effect，故此纯模块单独放行。
      "no-restricted-imports": [
        ...noRestrictedKernelAndCrossPackageImports([
          "!**/kernel/src/domain",
          "!**/kernel/src/domain/contract-version.ts",
          "!**/kernel/src/daemon",
          "!**/kernel/src/daemon/registry.ts",
        ]),
      ],
      "no-restricted-syntax": [
        "error",
        ...kernelDeepImportSyntaxRestrictions([
          "packages/kernel/src/domain/contract-version.ts",
          "packages/kernel/src/daemon/registry.ts",
        ]),
      ],
    },
  },
  {
    files: ["packages/application/src/**/*.{ts,tsx,js,mjs}", "packages/kernel/src/**/*.{ts,tsx,js,mjs}"],
    ignores: portPhysicalIoBoundaryKnownDebtFiles,
    rules: {
      "no-restricted-imports": [...noRestrictedKernelAndPhysicalIoImports()],
      "no-restricted-syntax": ["error", ...packageSyntaxRestrictions, ...physicalIoSyntaxRestrictions],
    },
  },
  {
    files: ["packages/gui/src/renderer/**/*.{ts,tsx,js,mjs}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: guiRendererRestrictedImportPaths,
          patterns: [
            {
              group: guiRendererRestrictedImportPatterns,
              message: guiBridgeOnlyMessage,
            },
            guiRendererAuthorizationBoundary,
          ],
        },
      ],
      "no-restricted-syntax": [
        "error",
        ...packageSyntaxRestrictions,
        {
          selector: `ImportExpression[source.type='Literal'][source.value=/${guiRendererRestrictedImportSourcePattern}/u]`,
          message: guiBridgeOnlyMessage,
        },
        {
          selector: `CallExpression[callee.name='require'][arguments.0.value=/${guiRendererRestrictedImportSourcePattern}/u]`,
          message: guiBridgeOnlyMessage,
        },
      ],
    },
  },
  {
    files: ["packages/gui/src/**/*.{ts,tsx,js,mjs}"],
    ignores: ["packages/gui/src/main/ipc-handlers.ts", "packages/gui/src/preload/electron-preload.ts"],
    rules: {
      "no-restricted-syntax": ["error", ...packageSyntaxRestrictions, ...guiIpcRestrictedSyntax],
    },
  },
  {
    files: ["packages/gui/src/renderer/**/*.{ts,tsx,js,mjs}"],
    ignores: ["packages/gui/src/renderer/model/time.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...packageSyntaxRestrictions,
        ...guiIpcRestrictedSyntax,
        ...guiRendererTimeFormatRestrictions,
      ],
    },
  },
  {
    files: ["packages/gui/src/main/ipc-handlers.ts"],
    rules: {
      "no-restricted-syntax": ["error", ...packageSyntaxRestrictions, ...guiIpcSyntaxWithoutIpcMainHandle],
    },
  },
  {
    files: ["packages/gui/src/preload/electron-preload.ts"],
    rules: {
      "no-restricted-syntax": ["error", ...packageSyntaxRestrictions, ...guiIpcSyntaxWithoutIpcRenderer],
    },
  },
  {
    files: ["packages/gui/**/*.{ts,tsx}", "packages/gui-fde/**/*.{ts,tsx}"],
    plugins: { "react-hooks": reactHooks },
    rules: {
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "warn",
    },
  },
  {
    // dec_42EB7B8F636C12381A447E52A3/CH2: gui-fde must stay decoupled from gui and use workspace barrels.
    files: ["packages/gui-fde/**/*.{ts,tsx,js,mjs}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            { name: "@harness-anything/gui", message: "packages/gui-fde must remain decoupled from packages/gui." },
          ],
          patterns: [
            ...noRestrictedKernelImportOptions().patterns,
            crossPackageRelativeSourcePattern,
            {
              group: ["@harness-anything/gui/*", "**/packages/gui/**"],
              message: "packages/gui-fde must remain decoupled from packages/gui.",
            },
          ],
        },
      ],
      "no-restricted-syntax": ["error", ...packageSyntaxRestrictions, ...crossPackageRelativeSourceSyntaxRestrictions],
    },
  },
  ...kernelImportKnownDebtOverrides,
  {
    files: [
      "packages/cli/**/*.{ts,tsx,js,mjs}",
      "packages/daemon/test/**/*.{ts,tsx,js,mjs}",
      "packages/preset/**/*.{ts,tsx,js,mjs}",
      "packages/application/test/**/*.{ts,tsx,js,mjs}",
    ],
    rules: {
      "no-restricted-imports": [...noRestrictedKernelAndCrossPackageImports()],
      "no-restricted-syntax": [
        "error",
        ...packageImportSyntaxRestrictions,
        ...crossPackageRelativeSourceSyntaxRestrictions,
      ],
    },
  },
  {
    files: ["packages/{cli,preset}/src/**/*.{ts,tsx,js,mjs}"],
    rules: {
      "no-restricted-syntax": ["error", ...packageSyntaxRestrictions, ...crossPackageRelativeSourceSyntaxRestrictions],
    },
  },
  {
    files: ["packages/gui/test-support/**/*.{ts,tsx,js,mjs}"],
    rules: {
      "no-restricted-imports": [...noRestrictedKernelAndCrossPackageImports()],
      "no-restricted-syntax": [
        "error",
        ...packageImportSyntaxRestrictions,
        ...crossPackageRelativeSourceSyntaxRestrictions,
      ],
    },
  },
  {
    // Tooling may depend on workspaces, but it must resolve them through package exports.
    files: ["tools/**/*.mjs"],
    rules: {
      "no-restricted-imports": ["error", { patterns: [crossPackageRelativeSourcePattern] }],
      "no-restricted-syntax": ["error", ...crossPackageRelativeSourceSyntaxRestrictions],
    },
  },
);
