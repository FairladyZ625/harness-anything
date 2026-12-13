/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    // 1. Runtime circular dependencies (excluding type-only imports, matching import-cycle-graph.mjs)
    {
      name: "no-runtime-circular",
      severity: "error",
      comment: "Runtime import cycles across production or tooling modules are forbidden.",
      from: {
        path: "^(?:packages/[^/]+/src|tools)/",
        pathNot: "(?:^|/)(?:__fixtures__|fixtures|test|tests|test-support)/|\\.(?:test|spec|vitest)\\.",
      },
      to: {
        circular: true,
      },
    },

    // 2. C4 9-package DAG: delivery leaves (cli, gui) cannot be imported by any workspace package
    {
      name: "c4-no-import-of-delivery-leaves",
      severity: "error",
      comment: "No workspace package may depend on delivery leaves (cli, gui, gui-fde).",
      from: {
        path: "^packages/[^/]+/src/",
        pathNot: "^packages/(?:cli|gui)/src/",
      },
      to: {
        path: "^packages/(?:cli|gui|gui-fde)/",
      },
    },

    // 3. C4 9-package DAG: only cli and gui may depend on daemon
    {
      name: "c4-daemon-only-from-delivery-leaves",
      severity: "error",
      comment: "Only cli and gui delivery leaves may depend on the daemon composition root.",
      from: {
        path: "^packages/(?!cli/|gui/|daemon/)[^/]+/src/",
      },
      to: {
        path: "^packages/daemon/",
      },
    },

    // 4. C4 9-package DAG: storage may only depend inward on kernel
    {
      name: "c4-storage-inward-only",
      severity: "error",
      comment:
        "packages/storage must depend inward on kernel only, not delivery/application/authorization/preset packages.",
      from: {
        path: "^packages/storage/src/",
      },
      to: {
        path: "^packages/(?:application|authorization|cli|daemon|dsh-plugin|gui|gui-fde|preset)/",
      },
    },

    // 5. C4 9-package DAG: kernel must not depend on any sibling workspace package
    {
      name: "c4-kernel-no-sibling-packages",
      severity: "error",
      comment: "packages/kernel is the innermost core and must not depend on sibling workspace packages.",
      from: {
        path: "^packages/kernel/src/",
      },
      to: {
        path: "^packages/(?!kernel/)[^/]+/",
      },
    },

    // 6. C4 9-package DAG: application CQRS purity (no daemon/storage/authorization/preset/cli/gui/dsh-plugin)
    {
      name: "c4-application-pure-core-only",
      severity: "error",
      comment:
        "packages/application/src must not import daemon, storage, authorization, preset, dsh-plugin, cli, or gui.",
      from: {
        path: "^packages/application/src/",
      },
      to: {
        path: "^packages/(?!kernel/|application/)[^/]+/",
      },
    },
    {
      name: "application-no-host-runtime-deps",
      severity: "error",
      comment: "packages/application/src must not import host/process/network/thread/pty runtime dependencies.",
      from: {
        path: "^packages/application/src/",
      },
      to: {
        path: "^(?:node:)?(?:child_process|http|http2|https|net|tls|worker_threads)(?:$|/)|^(?:ws|undici|node-pty)(?:$|/)",
      },
    },

    // 7. Application CQRS: commands must not import queries
    {
      name: "application-commands-no-queries",
      severity: "error",
      comment: "Application commands must not import application queries.",
      from: {
        path: "^packages/application/src/commands/",
      },
      to: {
        path: "^packages/application/src/queries/",
      },
    },

    // 8. C4 9-package DAG: authorization/preset/dsh-plugin may only depend on kernel
    {
      name: "c4-authorization-kernel-only",
      severity: "error",
      from: { path: "^packages/authorization/src/" },
      to: { path: "^packages/(?!kernel/|authorization/)[^/]+/" },
    },
    {
      name: "c4-preset-kernel-only",
      severity: "error",
      from: { path: "^packages/preset/src/" },
      to: { path: "^packages/(?!kernel/|preset/)[^/]+/" },
    },
    {
      name: "c4-dsh-plugin-kernel-only",
      severity: "error",
      from: { path: "^packages/dsh-plugin/src/" },
      to: { path: "^packages/(?!kernel/|dsh-plugin/)[^/]+/" },
    },

    // 9. Daemon 4-plane DAG: writer-cell -> runtime-engine -> fleet-sync -> daemon-host
    {
      name: "daemon-plane-writer-cell-no-upper-planes",
      severity: "error",
      comment: "Daemon writer-cell must not import runtime-engine, fleet-sync, or daemon-host.",
      from: { path: "^packages/daemon/src/writer-cell/" },
      to: { path: "^packages/daemon/src/(?:runtime-engine|fleet-sync|daemon-host)/" },
    },
    {
      name: "daemon-plane-runtime-engine-no-upper-planes",
      severity: "error",
      comment: "Daemon runtime-engine must not import fleet-sync or daemon-host.",
      from: { path: "^packages/daemon/src/runtime-engine/" },
      to: { path: "^packages/daemon/src/(?:fleet-sync|daemon-host)/" },
    },
    {
      name: "daemon-plane-fleet-sync-no-daemon-host",
      severity: "error",
      comment: "Daemon fleet-sync must not import daemon-host.",
      from: { path: "^packages/daemon/src/fleet-sync/" },
      to: { path: "^packages/daemon/src/daemon-host/" },
    },

    // 10. Kernel domain purity: no node IO/runtime, no ports/application/store/schemas, no effect runtime
    {
      name: "kernel-domain-no-io-or-upper-layers",
      severity: "error",
      comment: "packages/kernel/src/domain must stay pure and deterministic.",
      from: {
        path: "^packages/kernel/src/domain/",
      },
      to: {
        path: "^packages/kernel/src/(?:ports|application|store)/",
      },
    },
    {
      name: "kernel-domain-no-node-io",
      severity: "error",
      comment: "packages/kernel/src/domain must not import Node IO or runtime modules.",
      from: {
        path: "^packages/kernel/src/domain/",
      },
      to: {
        dependencyTypes: ["core"],
        path: "^(?:node:)?(?:fs|process|child_process|path|os|crypto|sqlite)$",
      },
    },
    {
      name: "kernel-domain-no-schema-or-effect-runtime",
      severity: "error",
      comment: "packages/kernel/src/domain must not value-import kernel schemas or Effect runtime.",
      from: {
        path: "^packages/kernel/src/domain/",
      },
      to: {
        path: "^packages/kernel/src/schemas/|node_modules/effect/",
        dependencyTypesNot: ["type-only"],
      },
    },

    // 11. Kernel/Application physical IO must go through explicit ports
    {
      name: "kernel-application-no-physical-io",
      severity: "error",
      comment: "Kernel/application physical I/O must be routed through an explicit port implementation file.",
      from: {
        path: "^packages/(?:kernel|application)/src/",
        pathNot: "^packages/kernel/src/(?:daemon/registry|local/local-layout-file-system)\\.ts$",
      },
      to: {
        dependencyTypes: ["core"],
        path: "^(?:node:)?(?:fs(?:/promises)?|child_process)$",
      },
    },

    // 12. Database driver boundary: only packages/storage/src may import DB drivers
    {
      name: "db-driver-storage-only",
      severity: "error",
      comment: "Database drivers belong exclusively in packages/storage/src.",
      from: {
        path: "^packages/[^/]+/src/",
        pathNot: "^packages/storage/src/",
      },
      to: {
        path: "^(?:node:sqlite|better-sqlite3|sqlite3|pg|postgres|mysql2?|mongodb|node_modules/(?:better-sqlite3|sqlite3|pg|postgres|mysql2?|mongodb|@effect/sql|@electric-sql|drizzle-orm|kysely|prisma)/)",
      },
    },

    // 13. GUI renderer isolation: bridge only
    {
      name: "gui-renderer-bridge-only",
      severity: "error",
      comment:
        "GUI renderer must consume window.harness bridge only (no electron, application, kernel, main, preload, builtin/keycloak auth).",
      from: {
        path: "^packages/gui/src/renderer/",
      },
      to: {
        path: "^(?:electron|node_modules/electron/|packages/(?:application|kernel)/|packages/gui/src/(?:main|preload)/|packages/authorization/src/(?:builtin|keycloak)/)",
      },
    },

    // 14. Authorization internal slice isolation
    {
      name: "auth-builtin-no-react-or-keycloak",
      severity: "error",
      from: { path: "^packages/authorization/src/builtin/" },
      to: { path: "^(?:react|node_modules/react/|packages/authorization/src/(?:keycloak|gui|keycloak-gui)/)" },
    },
    {
      name: "auth-keycloak-no-react-or-gui",
      severity: "error",
      from: { path: "^packages/authorization/src/keycloak/" },
      to: { path: "^(?:react|node_modules/react/|packages/authorization/src/(?:builtin|gui|keycloak-gui)/)" },
    },
    {
      name: "auth-hosts-subpath-boundary",
      severity: "error",
      from: { path: "^packages/daemon/src/" },
      to: { path: "^packages/authorization/src/(?:gui|keycloak-gui)/" },
    },
    {
      name: "auth-gui-subpath-boundary",
      severity: "error",
      from: { path: "^packages/gui/src/" },
      to: { path: "^packages/authorization/src/(?:builtin|keycloak)/" },
    },

    // 15. Writer isolate: no process/network/host/storage-pg in SQLite writer
    {
      name: "writer-isolate-no-host-or-process",
      severity: "error",
      from: { path: "^packages/daemon/src/writer-cell/" },
      to: {
        path: "^(?:node:(?:child_process|http|https|http2|net|tls|dgram|dns)|packages/daemon/src/(?:runtime-engine|fleet-sync|daemon-host)/|packages/storage/src/store/local-version-control-system\\.ts)",
      },
    },
    {
      name: "writer-isolate-sqlite-no-pg",
      severity: "error",
      from: { path: "^packages/daemon/src/writer-cell/repo-writer-worker\\.ts$" },
      to: { path: "^packages/storage/src/(?:pg|postgres)/" },
    },

    // 16. Kernel ports must not depend on upper kernel layers (application/store) or controllers
    {
      name: "kernel-ports-no-upper-layers",
      severity: "error",
      from: { path: "^packages/kernel/src/ports/" },
      to: {
        path: "^(?:packages/kernel/src/(?:application|store)/|packages/(?:cli|gui|adapters)/)",
      },
    },
  ],
  options: {
    doNotFollow: {
      path: "node_modules",
    },
    exclude: {
      path: "(?:^|/)(?:dist|dist-electron|app-node_modules|coverage|build|\\.b5-baseline|__fixtures__|fixtures|test|tests|test-support|e2e)/|\\.(?:test|spec|vitest)\\.",
    },
    tsPreCompilationDeps: false,
    tsConfig: {
      fileName: "tsconfig.json",
    },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["types", "import", "node", "default"],
      mainFields: ["types", "module", "main"],
    },
    reporterOptions: {
      dot: {
        collapsePattern: "node_modules/(@[^/]+/[^/]+|[^/]+)",
      },
    },
  },
};
