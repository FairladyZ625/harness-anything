import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  openSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { pipeline } from "node:stream/promises";
import { connect, createServer, type Socket } from "node:net";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { consumeKnownError } from "@harness-anything/kernel";
import {
  managedIdentityPolicy,
  managedAuthorizationSettingsPolicy,
  identityHealthProbePolicy,
} from "@harness-anything/kernel/internal/domain/managed-identity-policy.ts";
import type { ManagedRbacHost } from "./managed-host.ts";
import type { ManagedRbacRequest, ManagedRbacListener, CertificateMode } from "@harness-anything/kernel";
import { KeycloakPolicyAdapter, type KeycloakLegacyRoleMigrationReceipt } from "./keycloak-policy-adapter.ts";
import { keycloakLoginAttributes, keycloakLoginMappers } from "./keycloak-login-client.ts";
import { transientTransportFailure } from "./oidc-session-helpers.ts";
import { withSessionFileLock } from "./oidc-session-store-lock.ts";
import {
  alignSessionLifetime,
  sessionLifetimeBounds,
  sessionLifetimeRealmSettings,
} from "./keycloak-session-lifetime.ts";

import {
  ensureSelfSignedCertificate,
  firstReachableAddress,
  installUploadedCertificate,
  isManagedListenerPair,
  ListenerKeyExposedError,
  listenerMaterialProblem,
  listenerVersion,
  pruneListenerCertificateVersions,
  publicListener,
  requestedListener,
  validateListenerInput,
  type ListenerWriteStage,
} from "./managed-rbac-listener-certificate.ts";
import { stopManagedPostgresOrphan } from "./managed-postgres-orphan.ts";
import { stopManagedKeycloakOrphan } from "./managed-keycloak-orphan.ts";
import { minimalWindowsPowerShellEnv, windowsPostgresLaunch } from "./windows-restricted-launch.ts";
import { fetchManagedArtifactResource } from "./managed-artifact-download.ts";
import {
  MANAGED_RBAC_ACCESS_ADMIN_JOURNAL_SCHEMA,
  ManagedRbacRelocationService,
  writeManagedRbacCenterClientSecret,
  type ManagedRbacConfig,
  type ManagedRbacManagedConfig,
  type ManagedRbacRelocationExportOptions,
  type ManagedRbacRelocationImportOptions,
  type ManagedRbacSupportedPlatform,
} from "./managed-rbac-relocation.ts";

export const managedRbacVersions = Object.freeze({
  keycloak: "26.7.3",
  java: "21.0.12.1+1",
  postgres: "18.3.0",
});
const relocationCliTimeoutMs = 30 * 60_000;

type SupportedPlatform = ManagedRbacSupportedPlatform;

export function managedKeycloakListenerEnvironment(
  listener: ManagedRbacListener,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const keycloakPath = (filePath: string): string => (platform === "win32" ? filePath.replaceAll("\\", "/") : filePath);
  return {
    KC_HTTPS_CERTIFICATE_FILE: keycloakPath(listener.certificateFile),
    KC_HTTPS_CERTIFICATE_KEY_FILE: keycloakPath(listener.certificateKeyFile),
  };
}

interface Artifact {
  readonly name: "keycloak" | "java" | "postgres";
  readonly url: string;
  readonly checksumUrl: string;
  readonly algorithm: "sha1" | "sha256";
  readonly checksumFormat: "raw" | "github-release";
  readonly archive: "tar.gz" | "jar-txz" | "zip";
}

type ManagedChild = "postgres" | "keycloak";

/**
 * A managed child that reached readiness and then exited is supervised in-process: the daemon that
 * owns it restarts it instead of forgetting it until the next daemon start. These events go to the
 * daemon's lifecycle log so an operator sees the exit and every restart attempt.
 */
export type ManagedRbacLifecycleEvent =
  | {
      readonly event: "rbac_child_exited";
      readonly service: ManagedChild;
      readonly exitCode: number | null;
      readonly signal: NodeJS.Signals | null;
    }
  | {
      readonly event: "rbac_restart_scheduled";
      readonly service: ManagedChild;
      readonly delayMs: number;
      readonly attempt: number;
    }
  | {
      readonly event: "rbac_restart";
      readonly service: ManagedChild;
      readonly ok: boolean;
      readonly error?: string;
    }
  | {
      readonly event: "rbac_listener_cleanup_failed";
      readonly error: string;
    };

export interface ManagedRbacPorts {
  readonly fetch: typeof fetch;
  readonly spawn: typeof spawn;
  readonly now: () => string;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly random?: () => number;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  /** Accepted repository declarations projected to Policy scopes; [] when no repo host is wired. */
  readonly readArtifactActionScopes: () => Promise<readonly string[]>;
  readonly auditLegacyRoleMigration?: (receipt: KeycloakLegacyRoleMigrationReceipt) => void | Promise<void>;
  readonly restoreAccessAdminJournal?: (journal: unknown) => void;
  readonly recordLifecycle?: (event: ManagedRbacLifecycleEvent) => void;
  readonly onListenerWriteStage?: (stage: ListenerWriteStage) => void;
  readonly protectedListenerPaths?: () => readonly string[];
}

export interface ManagedPostgresBinaries {
  readonly initdb: string;
  readonly postgres: string;
  readonly pgCtl: string;
}

const defaultPorts: ManagedRbacPorts = {
  fetch,
  spawn,
  now: () => new Date().toISOString(),
  platform: process.platform,
  arch: process.arch,
  readArtifactActionScopes: async () => [],
};

export class ManagedRbacService {
  readonly #host: ManagedRbacHost;
  #execute(command: string, args: readonly string[]): void {
    run(command, args, this.#host.runProcessText);
  }
  readonly #root: string;
  readonly #ports: ManagedRbacPorts;
  readonly #children = new Map<ManagedChild, ChildProcess>();
  readonly #readiness = new Map<ManagedChild, Promise<void>>();
  /** Children that reached readiness: only these are restarted when they exit. */
  readonly #supervised = new Set<ManagedChild>();
  /** Windows has no portable process-group handle; retain a cleanup obligation after kc.bat exits. */
  #keycloakCleanupPending = false;
  #lifecycle: Promise<unknown> = Promise.resolve();
  #closingPassthrough: Promise<void> = Promise.resolve();
  /** Set while an operator or the daemon is stopping the services; exit supervision stays quiet. */
  #stopping = false;
  #restartTimer: ReturnType<typeof setTimeout> | null = null;
  #restartAttempts = 0;

  constructor(userRoot: string, host: ManagedRbacHost, ports: Partial<ManagedRbacPorts> = {}) {
    this.#host = host;
    this.#root = path.join(userRoot, "rbac");
    this.#ports = { ...defaultPorts, ...ports };
  }

  /** Lifecycle operations run one at a time: a start asked for while the daemon is still resuming waits for it. */
  run(request: ManagedRbacRequest, ownerRecovery = false): Promise<Record<string, unknown>> {
    if (request.mode !== "external" && request.operation === "health") return this.health();
    const run = this.#lifecycle.then(() => this.#run(request, ownerRecovery));
    this.#lifecycle = run.catch(consumeKnownError);
    return run;
  }

  /**
   * The authorization server is part of the center, so a daemon start brings the managed one back.
   * Keycloak keeps its sessions in PostgreSQL: people who were signed in stay signed in.
   */
  async resume(): Promise<void> {
    const config = this.#readConfigIfPresent();
    if (config?.mode !== "managed" || config.stopped) return;
    await this.run({ operation: "start" });
  }

  /**
   * The login listener's certificate pair for daemon-owned TLS surfaces that serve the same
   * machines (the fleet center reuses it when its start carries no explicit certificate).
   * The private-key path stays daemon-side; the sanitized listener read never carries it out.
   */
  loginListenerCertificate(): { readonly certificateFile: string; readonly certificateKeyFile: string } | null {
    const listener = this.#readConfigIfPresent()?.listener;
    return listener
      ? { certificateFile: listener.certificateFile, certificateKeyFile: listener.certificateKeyFile }
      : null;
  }

  exportRelocationBundle(input: ManagedRbacRelocationExportOptions): Promise<Record<string, unknown>> {
    const exported = this.#lifecycle.then(() => this.#relocationService().exportBundle(input));
    this.#lifecycle = exported.catch(consumeKnownError);
    return exported;
  }

  importRelocationBundle(input: ManagedRbacRelocationImportOptions): Promise<Record<string, unknown>> {
    const imported = this.#lifecycle.then(() => this.#relocationService().importBundle(input));
    this.#lifecycle = imported.catch(consumeKnownError);
    return imported;
  }

  #relocationService(): ManagedRbacRelocationService {
    return new ManagedRbacRelocationService(this.#root, {
      readConfig: () => this.#readManagedConfig(),
      writeConfig: (config) => this.#writeConfig(config),
      readCenterClientSecret: () => readFileSync(path.join(this.#root, "center-client-secret"), "utf8").trim(),
      writeCenterClientSecret: (secret) => writeManagedRbacCenterClientSecret(this.#root, secret),
      requireRunningServices: () => this.#requireRunningManagedServices(),
      pruneExpiredExecutionClients: async (config) => {
        const { accessToken, adapter } = await this.#centerAdminContext(config);
        return adapter.pruneExpiredExecutionClients(accessToken);
      },
      stopKeycloak: () => this.#stopKeycloakForRelocation(),
      restartKeycloak: () => this.#restartKeycloakAfterRelocation(),
      runKeycloakCli: (args, config) => this.#runKeycloakCli(args, config),
      prepareListenerMaterial: (request, config, certificateMode) =>
        this.#prepareListenerMaterial(request, config, { kind: "uploaded", certificateMode }),
      pruneListenerVersions: (active, previous) => this.#pruneListenerVersions(active, previous),
    });
  }

  async #run(request: ManagedRbacRequest, ownerRecovery: boolean): Promise<Record<string, unknown>> {
    const operation = request.operation ?? "bootstrap";
    if (request.mode === "external") return this.#configureExternal(request);
    if (operation === "stop") {
      const config = this.#readConfigIfPresent();
      if (config?.mode === "managed") this.#writeConfig({ ...config, stopped: true });
      return this.#stopManagedChildren();
    }
    if (operation === "listener") {
      const config = this.#readManagedConfig();
      const { listener } = config;
      return {
        ok: true,
        command: "rbac-listener",
        listener: listener ? publicListener(listener) : null,
        certificateMode: config.certificateMode ?? (listener ? "domain" : "self-signed"),
        version: listenerVersion(listener, config.certificateMode, config.listenerGeneration),
      };
    }
    if (operation === "listener-set") return this.#setListener(request, ownerRecovery);
    if (operation === "backup") return this.#backup(request);
    if (operation === "restore") return this.#restore(request);
    if (operation === "relocation-export") {
      if (!request.backupDir)
        throw managedRbacError("rbac_relocation_bundle_invalid", "Relocation export requires a bundle directory.");
      return this.#relocationService().exportBundle({
        bundleDir: request.backupDir,
        edgeJoinJournal: {
          schema: MANAGED_RBAC_ACCESS_ADMIN_JOURNAL_SCHEMA,
          entries: request.accessAdminJournal ?? [],
        },
      });
    }
    if (operation === "relocation-import") {
      if (!request.backupDir || !request.loginUrl)
        throw managedRbacError(
          "rbac_relocation_bundle_invalid",
          "Relocation import requires a bundle directory and login URL.",
        );
      const config = this.#readManagedConfig(),
        listener = config.listener,
        listenAddress = request.listenAddress ?? listener?.address,
        certificateFile = request.certificateFile ?? listener?.certificateFile,
        certificateKeyFile = request.certificateKeyFile ?? listener?.certificateKeyFile;
      if (!listenAddress || !certificateFile || !certificateKeyFile)
        throw managedRbacError(
          "rbac_relocation_login_url_invalid",
          "Configure the target managed RBAC TLS listener before importing its relocation bundle.",
        );
      const result = await this.#relocationService().importBundle({
        bundleDir: request.backupDir,
        loginUrl: request.loginUrl,
        listenAddress,
        certificateFile,
        certificateKeyFile,
        certificateMode:
          request.certificateMode === "internal-ca" || config.certificateMode === "internal-ca"
            ? "internal-ca"
            : "domain",
      });
      this.#ports.restoreAccessAdminJournal?.(result.edgeJoinJournal);
      const { accessToken, adapter } = await this.#centerAdminContext(this.#readManagedConfig());
      await adapter.syncLoginClients(accessToken);
      return result;
    }
    const started = Date.now();
    if (operation === "bootstrap" || operation === "upgrade") await this.#install();
    await this.start();
    const health = await this.#waitUntilReady();
    await this.#syncRealm();
    return {
      ok: true,
      command: `rbac-${operation}`,
      mode: "managed",
      versions: managedRbacVersions,
      coldStartMs: Date.now() - started,
      ...health,
    };
  }

  async start(): Promise<void> {
    this.#stopping = false;
    this.#cancelRestart();
    const config = this.#readConfig();
    if (config.mode === "external") return;
    if (!existsSync(managedExecutable(this.#root, "runtime/postgres/bin/postgres", this.#ports.platform)))
      throw managedRbacError("rbac_not_installed", "Run ha bootstrap before starting managed RBAC services.");
    if (
      config.listener &&
      !isManagedListenerPair(this.#root, config.listener) &&
      existsSync(config.listener.certificateFile)
    ) {
      const previousListener = config.listener;
      const migrated = installUploadedCertificate(
        this.#root,
        previousListener.certificateFile,
        previousListener.certificateKeyFile,
        [previousListener.address, previousListener.hostname],
        this.#host.validateCertificateNames,
        this.#ports.onListenerWriteStage,
      );
      const nextListener: ManagedRbacListener = {
        ...previousListener,
        certificateFile: migrated.certificateFile,
        certificateKeyFile: migrated.certificateKeyFile,
      };
      const nextConfig: ManagedRbacConfig = {
        ...config,
        stopped: false,
        listenerGeneration: migrated.generation,
        listener: nextListener,
      };
      try {
        this.#writeConfig(nextConfig);
      } catch (error) {
        /* @gate-identity state-store/runtime-instance.authorization-configuration */ rmSync(
          path.dirname(migrated.certificateFile),
          { recursive: true, force: true },
        );
        throw error;
      }
      this.#pruneListenerVersions(nextListener, previousListener);
    } else if (config.stopped) {
      this.#writeConfig({ ...config, stopped: false });
    }
    await this.#startPostgres();
    // A stop issued while PostgreSQL was starting owns the teardown; do not add Keycloak after it.
    if (this.#stopping) return;
    await this.#startKeycloak();
  }

  /** Install and resolve only the managed PostgreSQL artifact for isolated storage integration tests. */
  async ensurePostgresBinaries(): Promise<ManagedPostgresBinaries> {
    const platform = supportedPlatform(this.#ports.platform, this.#ports.arch),
      runtime = path.join(this.#root, "runtime"),
      postgresArtifact = artifactManifest(platform).find((artifact) => artifact.name === "postgres");
    if (!postgresArtifact)
      throw managedRbacError("rbac_artifact_missing", "The managed artifact manifest has no PostgreSQL entry.");
    /* @gate-identity non-state/environment-io.ee9a148662221fb5 */ mkdirSync(runtime, { recursive: true, mode: 0o700 });
    await this.#installArtifact(postgresArtifact, runtime);
    return {
      initdb: managedExecutable(this.#root, "runtime/postgres/bin/initdb", this.#ports.platform),
      postgres: managedExecutable(this.#root, "runtime/postgres/bin/postgres", this.#ports.platform),
      pgCtl: managedExecutable(this.#root, "runtime/postgres/bin/pg_ctl", this.#ports.platform),
    };
  }

  async stop(): Promise<Record<string, unknown>> {
    this.#stopping = true;
    this.#cancelRestart();
    // Join the lifecycle queue: an automatic restart already in its async start phase must finish or
    // abort before the teardown scans children, so a stop can never leave a later spawn behind it.
    const stopped = this.#lifecycle.then(() => this.#stopChildren());
    this.#lifecycle = stopped.catch(consumeKnownError);
    return stopped;
  }

  async #stopChildren(): Promise<Record<string, unknown>> {
    const stopped: string[] = [];
    for (const name of ["keycloak", "postgres"] as const) if (await this.#stopChild(name)) stopped.push(name);
    await this.#closingPassthrough;
    return { ok: true, command: "rbac-stop", stopped };
  }

  #closePassthrough(passthrough: PassthroughListener | undefined): Promise<void> {
    if (!passthrough) return Promise.resolve();
    const closing = this.#closingPassthrough.then(() => passthrough.close());
    this.#closingPassthrough = closing.catch(consumeKnownError);
    return closing;
  }

  /**
   * Stops children from a caller that already owns the lifecycle queue (a run operation such as
   * backup/restore/stop). Public stop() must not be used there: it would append its teardown behind
   * the very task awaiting it.
   */
  async #stopManagedChildren(): Promise<Record<string, unknown>> {
    this.#stopping = true;
    this.#cancelRestart();
    return this.#stopChildren();
  }

  async #stopChild(name: ManagedChild): Promise<boolean> {
    const child = this.#children.get(name);
    if (!child) {
      // A Windows launcher can exit while the Java descendant remains alive. The launcher handle is
      // then gone, but the ownership-verified port scan still gives stop() one last safe cleanup
      // route. Do not clear the obligation unless that scan completes successfully.
      if (name === "keycloak" && this.#keycloakCleanupPending) {
        const config = this.#readConfigIfPresent();
        if (config?.mode === "managed") {
          await this.#stopKeycloakOrphan(config);
          return true;
        }
        this.#keycloakCleanupPending = false;
      }
      return false;
    }
    const processGroup = name === "keycloak" && this.#ports.platform !== "win32" ? child.pid : undefined;
    if (name === "keycloak" && this.#ports.platform === "win32" && child.pid !== undefined) {
      let launcherExitedDuringTreeStop = child.exitCode != null || child.signalCode != null;
      const markLauncherExited = () => {
        launcherExitedDuringTreeStop = true;
      };
      child.once("exit", markLauncherExited);
      child.once("error", markLauncherExited);
      let result: Awaited<ReturnType<ManagedRbacHost["runProcessExitAsync"]>>;
      try {
        result = await this.#host.runProcessExitAsync(
          "taskkill.exe",
          ["/PID", String(child.pid), "/T", "/F"],
          undefined,
          undefined,
          undefined,
          undefined,
          { timeoutMs: managedIdentityPolicy.defaultValue.timeoutMs },
        );
      } finally {
        child.removeListener("exit", markLauncherExited);
        child.removeListener("error", markLauncherExited);
      }
      // The launcher can emit exit while taskkill is still awaited, leaving its Java descendant
      // outside #children. Preserve that cleanup obligation and re-scan the owned ports before
      // accepting either a successful or a failed tree termination result.
      if (launcherExitedDuringTreeStop) {
        const config = this.#readConfigIfPresent();
        if (config?.mode !== "managed")
          throw managedRbacError(
            "rbac_process_stop_failed",
            "The managed Keycloak launcher exited before its process tree could be verified.",
          );
        await this.#stopKeycloakOrphan(config);
      }
      if (result.exitCode !== 0 && !launcherExitedDuringTreeStop && child.exitCode == null && child.signalCode == null)
        throw managedRbacError("rbac_process_stop_failed", "The managed Keycloak process tree could not be stopped.");
    }
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const completionEvent = processGroup === undefined ? "exit" : "close";
      const timers: { hard?: ReturnType<typeof setTimeout>; force?: ReturnType<typeof setTimeout> } = {},
        fail = (error: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timers.hard);
          clearTimeout(timers.force);
          child.removeListener(completionEvent, finish);
          reject(error);
        },
        finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timers.hard);
          clearTimeout(timers.force);
          child.removeListener(completionEvent, finish);
          resolve();
        };
      // A child that never emits exit (a spawn error leaves no live pid) must not hang the stop.
      timers.hard = setTimeout(() => {
        void Promise.resolve()
          .then(() => signalChild(child, "SIGKILL", processGroup, this.#ports.platform))
          .then(() => {
            timers.force = setTimeout(finish, 1_000);
          }, fail);
      }, 4_000);
      timers.hard.unref();
      child.once(completionEvent, finish);
      if (
        (child.exitCode !== null && child.exitCode !== undefined) ||
        (child.signalCode !== null && child.signalCode !== undefined)
      ) {
        if (processGroup !== undefined) {
          void Promise.resolve()
            .then(() => {
              signalProcessGroup(processGroup, "SIGTERM");
              signalProcessGroup(processGroup, "SIGKILL");
            })
            .then(undefined, fail);
          return;
        }
        finish();
        return;
      }
      if (!(name === "keycloak" && this.#ports.platform === "win32" && child.pid !== undefined)) {
        void Promise.resolve()
          .then(() => signalChild(child, "SIGTERM", processGroup, this.#ports.platform))
          .then(undefined, fail);
      }
    });
    if (processGroup !== undefined) signalProcessGroup(processGroup, "SIGKILL");
    if (name === "keycloak" && this.#ports.platform === "win32") this.#keycloakCleanupPending = false;
    this.#children.delete(name);
    this.#readiness.delete(name);
    return true;
  }

  /**
   * The listener is one value in the managed configuration, changed against the version an
   * administrator read. Keycloak restarts under it; a listener Keycloak cannot start with is not kept.
   * The listener's hostname becomes the token issuer, so a session signed in under the previous
   * issuer is refused at its next renewal and signs in again.
   */
  async #setListener(request: ManagedRbacRequest, ownerRecovery: boolean): Promise<Record<string, unknown>> {
    if (
      request.certificateMode !== undefined &&
      !["self-signed", "domain", "internal-ca"].includes(request.certificateMode)
    )
      throw managedRbacError("rbac_listener_invalid", "Certificate mode must be self-signed, domain, or internal-ca.");
    const config = this.#readManagedConfig(),
      currentVersion = listenerVersion(config.listener, config.certificateMode, config.listenerGeneration),
      expectedVersion = request.expectedVersion;
    if (!expectedVersion)
      throw managedRbacError(
        "rbac_listener_invalid",
        "Changing the listener requires --expected-version; read it with --operation listener.",
      );
    if (expectedVersion !== currentVersion)
      return { ok: false, code: "version_conflict", command: "rbac-listener-set", expectedVersion, currentVersion };
    const previousListenerIsUsable = () =>
      !config.listener || listenerMaterialProblem(config.listener, this.#host.validateCertificateNames) === undefined;
    let previousListenerUsable = previousListenerIsUsable();
    const requireRecoveryEligibility = () => {
      if (ownerRecovery && previousListenerUsable)
        throw managedRbacError(
          "authorization_denied",
          "The listener is healthy. Sign in with access management to change it.",
        );
    };
    requireRecoveryEligibility();
    const plan = this.#resolveListenerPlan(request, config),
      prepared = await this.#prepareListenerMaterial(request, config, plan),
      { listener, listenerGeneration, stagedDirectory } = prepared,
      { listener: _replaced, listenerGeneration: _oldGeneration, certificateMode: _oldMode, ...loopback } = config;
    const nextConfig: ManagedRbacConfig = listener
      ? { ...loopback, listener, listenerGeneration, certificateMode: plan.certificateMode }
      : { ...loopback, certificateMode: plan.certificateMode };
    let configCommitted = false;
    try {
      this.#stopping = true;
      await this.#stopChild("keycloak");
      if (ownerRecovery) {
        previousListenerUsable = previousListenerIsUsable();
        requireRecoveryEligibility();
      }
      this.#writeConfig(nextConfig);
      configCommitted = true;
      await this.start();
      await this.#waitUntilReady();
    } catch (error) {
      this.#stopping = true;
      await this.#stopChild("keycloak").catch(consumeKnownError);
      if (configCommitted) this.#writeConfig(config);
      if (stagedDirectory) this.#pruneListenerVersions(config.listener, undefined);
      if (previousListenerUsable) {
        await this.start();
        await this.#waitUntilReady();
      }
      throw this.#host.mapListenerBindError(error);
    }
    const cleanup = this.#pruneListenerVersions(listener, config.listener);
    const cleanupWarning = cleanup.ok ? undefined : cleanup.error;
    return {
      ok: true,
      command: "rbac-listener-set",
      listener: listener ? publicListener(listener) : null,
      certificateMode: plan.certificateMode,
      version: listenerVersion(listener, plan.certificateMode, listenerGeneration),
      ...(cleanupWarning ? { cleanupWarning } : {}),
    };
  }

  #pruneListenerVersions(
    activeListener: ManagedRbacListener | undefined,
    previousListener: ManagedRbacListener | undefined,
  ): { readonly ok: true } | { readonly ok: false; readonly error: string } {
    try {
      pruneListenerCertificateVersions(
        this.#root,
        activeListener,
        previousListener,
        this.#ports.protectedListenerPaths?.() ?? [],
        this.#ports.onListenerWriteStage,
      );
      return { ok: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#ports.recordLifecycle?.({ event: "rbac_listener_cleanup_failed", error: message });
      return { ok: false, error: message };
    }
  }

  #resolveListenerPlan(
    request: ManagedRbacRequest,
    config: ManagedRbacConfig,
  ): { readonly kind: "loopback" | "self-signed" | "uploaded"; readonly certificateMode: CertificateMode } {
    if (request.certificateMode === "self-signed") {
      if (request.certificateFile !== undefined || request.certificateKeyFile !== undefined)
        throw managedRbacError("rbac_listener_invalid", "Self-signed mode manages its own certificate files.");
      return { kind: "self-signed", certificateMode: "self-signed" };
    }
    if (request.certificateMode === "domain" || request.certificateMode === "internal-ca")
      return { kind: "uploaded", certificateMode: request.certificateMode };
    const hasEndpointOrUploadInputs = [
      request.listenAddress,
      request.hostname,
      request.port,
      request.certificateFile,
      request.certificateKeyFile,
    ].some((value) => value !== undefined);
    if (!hasEndpointOrUploadInputs) return { kind: "loopback", certificateMode: "self-signed" };
    return {
      kind: "uploaded",
      certificateMode: config.certificateMode === "internal-ca" ? "internal-ca" : "domain",
    };
  }

  async #prepareListenerMaterial(
    request: ManagedRbacRequest,
    config: ManagedRbacConfig,
    plan: { readonly kind: "loopback" | "self-signed" | "uploaded"; readonly certificateMode: CertificateMode },
  ): Promise<{
    readonly listener: ManagedRbacListener | undefined;
    readonly listenerGeneration: string | undefined;
    readonly stagedDirectory: string | undefined;
  }> {
    if (plan.kind === "loopback")
      return { listener: undefined, listenerGeneration: undefined, stagedDirectory: undefined };
    if (plan.kind === "self-signed") {
      const address = request.listenAddress ?? firstReachableAddress(),
        hostname = request.hostname ?? address,
        port = request.port ?? 8443,
        endpoint = validateListenerInput(address, hostname, port),
        generated = await ensureSelfSignedCertificate(
          this.#root,
          endpoint.hostname,
          endpoint.address,
          this.#host,
          {
            listener: config.listener,
            generation: config.listenerGeneration,
            certificateMode: config.certificateMode,
          },
          this.#ports.onListenerWriteStage,
        );
      return {
        listener: {
          ...endpoint,
          certificateFile: generated.certificateFile,
          certificateKeyFile: generated.certificateKeyFile,
        },
        listenerGeneration: generated.generation ?? randomBytes(12).toString("hex"),
        stagedDirectory: generated.stagedDirectory,
      };
    }
    const requested = requestedListener(request);
    if (!requested) return { listener: undefined, listenerGeneration: undefined, stagedDirectory: undefined };
    const installed = installUploadedCertificate(
      this.#root,
      requested.certificateFile,
      requested.certificateKeyFile,
      [requested.address, requested.hostname],
      this.#host.validateCertificateNames,
      this.#ports.onListenerWriteStage,
    );
    return {
      listener: {
        ...requested,
        certificateFile: installed.certificateFile,
        certificateKeyFile: installed.certificateKeyFile,
      },
      listenerGeneration: installed.generation,
      stagedDirectory: path.dirname(installed.certificateFile),
    };
  }

  async health(): Promise<Record<string, unknown>> {
    const config = this.#readConfig();
    if (!config.url)
      throw managedRbacError(
        "rbac_not_configured",
        "This daemon has no configured Keycloak endpoint; select a repository with an identity authority or configure one.",
      );
    const response = await this.#ports.fetch(`${config.url}/realms/${encodeURIComponent(config.realm)}`);
    return {
      ok: response.ok,
      ready: response.ok,
      mode: config.mode,
      url: config.url,
      browserUrl: config.listener ? managedRbacListenerUrl(config.listener) : config.url,
      consoleUrl: keycloakConsoleUrl(
        config.listener ? managedRbacListenerUrl(config.listener) : config.url,
        config.realm,
      ),
      realm: config.realm,
      clientId: config.clientId,
      status: response.status,
      ...(config.mode === "managed"
        ? { versions: config.versions }
        : { version: response.headers.get("x-keycloak-version") ?? response.headers.get("server") ?? "unknown" }),
    };
  }

  async #install(): Promise<void> {
    const platform = supportedPlatform(this.#ports.platform, this.#ports.arch);
    const runtime = path.join(this.#root, "runtime");
    /* @gate-identity non-state/environment-io.3095f85298fdb651 */ mkdirSync(runtime, { recursive: true, mode: 0o700 });
    for (const artifact of artifactManifest(platform)) await this.#installArtifact(artifact, runtime);
    this.#initializeDatabase();
    this.#writeRealmImport();
    const existing = this.#readConfigIfPresent(),
      ports = existing?.mode === "managed" ? undefined : await availableLoopbackPorts(),
      httpPort = existing?.mode === "managed" ? Number(new URL(existing.url).port) : ports![0],
      postgresPort = existing?.mode === "managed" && existing.postgresPort ? existing.postgresPort : ports![1],
      managementPort = existing?.mode === "managed" && existing.managementPort ? existing.managementPort : ports![2];
    const certificateMode =
      existing?.mode === "managed"
        ? (existing.certificateMode ?? (existing.listener ? "domain" : "self-signed"))
        : "self-signed";
    // A listener publishes the login service to the network. Bootstrap leaves Keycloak on loopback;
    // exposing it is an explicit listener-set, and an existing operator choice is preserved.
    const listener = existing?.mode === "managed" ? existing.listener : undefined;
    const listenerGeneration = existing?.mode === "managed" ? existing.listenerGeneration : undefined;
    this.#writeConfig({
      schema: "harness-managed-rbac/v1",
      mode: "managed",
      url: `http://127.0.0.1:${httpPort}`,
      realm: "harness",
      clientId: "harness-center",
      versions: managedRbacVersions,
      installedPlatform: platform,
      installedAt: this.#ports.now(),
      postgresPort,
      managementPort,
      ...(listener ? { listener } : {}),
      ...(listener && listenerGeneration ? { listenerGeneration } : {}),
      ...(certificateMode ? { certificateMode } : {}),
    });
  }

  async #installArtifact(artifact: Artifact, runtime: string): Promise<void> {
    const destination = path.join(runtime, artifact.name);
    const marker = path.join(destination, ".installed");
    if (existsSync(marker) && readFileSync(marker, "utf8").startsWith(`${artifact.url}\n`)) return;
    const downloads = path.join(this.#root, "downloads");
    /* @gate-identity non-state/environment-io.239ff21497907099 */ mkdirSync(downloads, {
      recursive: true,
      mode: 0o700,
    });
    const archive = path.join(
        downloads,
        `${artifact.name}.${artifact.archive === "jar-txz" ? "jar" : artifact.archive === "zip" ? "zip" : "tar.gz"}`,
      ),
      temporary = `${archive}.partial`;
    const payload = await fetchManagedArtifactResource({
      url: artifact.url,
      label: `${artifact.name} download`,
      errorCode: "rbac_download_failed",
      requireBody: true,
      fetch: this.#ports.fetch,
      now: this.#ports.now,
      sleep: this.#ports.sleep,
      random: this.#ports.random,
    });
    const publishedChecksum = await fetchManagedArtifactResource({
      url: artifact.checksumUrl,
      label: `${artifact.name} checksum`,
      errorCode: "rbac_checksum_unavailable",
      requireBody: false,
      fetch: this.#ports.fetch,
      now: this.#ports.now,
      sleep: this.#ports.sleep,
      random: this.#ports.random,
    });
    await pipeline(
      payload.body!,
      /* @gate-identity non-state/environment-io.9c7724b3aea98a89 */ createWriteStream(temporary, { mode: 0o600 }),
    );
    const checksumBody = await publishedChecksum.text(),
      expected = publishedDigest(artifact, checksumBody),
      actual = await digestFile(temporary, artifact.algorithm);
    if (!expected || actual !== expected) {
      /* @gate-identity non-state/environment-io.eb62b26beba48b5c */ rmSync(temporary, { force: true });
      throw managedRbacError("rbac_checksum_mismatch", `${artifact.name} did not match its published checksum.`);
    }
    /* @gate-identity non-state/environment-io.ee605250dd16e9ce */ renameSync(temporary, archive);
    /* @gate-identity non-state/environment-io.7d512e09128ade68 */ rmSync(destination, {
      recursive: true,
      force: true,
    });
    /* @gate-identity non-state/environment-io.ab94576188dc15d2 */ mkdirSync(destination, {
      recursive: true,
      mode: 0o700,
    });
    extractArtifact(archive, destination, artifact.archive, this.#ports.platform, this.#host.runProcessText);
    flattenSingleDirectory(destination);
    /* @gate-identity non-state/environment-io.333e4cba839e4439 */ writeFileSync(
      marker,
      `${artifact.url}\n${actual}\n`,
      {
        mode: 0o600,
      },
    );
  }

  #postgresPasswordFile(): string {
    return path.join(this.#root, "postgres-password");
  }

  #postgresPassword(): string {
    return readOrCreateSecret(this.#postgresPasswordFile());
  }

  #initializeDatabase(): void {
    const data = path.join(this.#root, "data", "postgres"),
      passwordFile = this.#postgresPasswordFile(),
      initdb = managedExecutable(this.#root, "runtime/postgres/bin/initdb", this.#ports.platform);
    if (existsSync(path.join(data, "PG_VERSION"))) return;
    /* @gate-identity non-state/environment-io.065df41e6759b402 */ mkdirSync(data, { recursive: true, mode: 0o700 });
    this.#postgresPassword();
    this.#execute(initdb, [
      "-D",
      data,
      "--username=postgres",
      "--auth=scram-sha-256",
      `--pwfile=${passwordFile}`,
      "--encoding=UTF8",
      "--no-locale",
    ]);
  }

  #writeRealmImport(): void {
    const secretFile = path.join(this.#root, "center-client-secret");
    if (!existsSync(secretFile))
      /* @gate-identity state-store/runtime-instance.authorization-configuration */ writeFileSync(
        secretFile,
        randomBytes(32).toString("hex"),
        { mode: 0o600 },
      );
    const realm = {
      realm: "harness",
      enabled: true,
      ...sessionLifetimeRealmSettings(sessionLifetimeBounds.defaultSeconds),
      registrationAllowed: managedAuthorizationSettingsPolicy.defaultValue.registrationAllowed,
      loginWithEmailAllowed: managedAuthorizationSettingsPolicy.defaultValue.loginWithEmailAllowed,
      clients: [
        {
          clientId: "harness-center",
          enabled: true,
          publicClient: false,
          serviceAccountsEnabled: true,
          authorizationServicesEnabled: true,
          // Grants are independent allow rules on one resource: any applicable grant permits, none denies.
          authorizationSettings: {
            policyEnforcementMode: managedAuthorizationSettingsPolicy.defaultValue.policyEnforcementMode,
            decisionStrategy: managedAuthorizationSettingsPolicy.defaultValue.decisionStrategy,
          },
          secret: readFileSync(secretFile, "utf8").trim(),
        },
        {
          clientId: "harness-gui",
          enabled: true,
          publicClient: true,
          standardFlowEnabled: true,
          redirectUris: ["http://127.0.0.1/*"],
          attributes: keycloakLoginAttributes,
          protocolMappers: keycloakLoginMappers("harness-center"),
        },
      ],
      users: [
        {
          username: "service-account-harness-center",
          enabled: true,
          serviceAccountClientId: "harness-center",
          clientRoles: {
            "realm-management": [
              "manage-users",
              "view-users",
              "manage-realm",
              "manage-clients",
              "view-clients",
              "manage-authorization",
              "view-authorization",
            ],
          },
        },
      ],
    };
    const importDir = path.join(this.#root, "runtime", "keycloak", "data", "import");
    /* @gate-identity state-store/runtime-instance.authorization-configuration */ mkdirSync(importDir, {
      recursive: true,
      mode: 0o700,
    });
    /* @gate-identity state-store/runtime-instance.authorization-configuration */ writeFileSync(
      path.join(importDir, "harness-realm.json"),
      `${JSON.stringify(realm, null, 2)}\n`,
      { mode: 0o600 },
    );
  }

  async #startPostgres(): Promise<void> {
    const active = this.#readiness.get("postgres");
    if (active) return active;
    const config = this.#readManagedConfig(),
      binary = managedExecutable(this.#root, "runtime/postgres/bin/postgres", this.#ports.platform),
      pgCtl = managedExecutable(this.#root, "runtime/postgres/bin/pg_ctl", this.#ports.platform),
      data = path.join(this.#root, "data", "postgres"),
      logs = path.join(this.#root, "logs");
    await stopManagedPostgresOrphan({
      host: this.#host,
      pgCtl,
      binary,
      data,
      port: config.postgresPort,
      platform: this.#ports.platform,
    });
    await this.#hardenPostgresAuthentication(binary, data);
    if (this.#stopping) return;
    /* @gate-identity non-state/environment-io.a4045c59c63fc3a2 */ mkdirSync(logs, { recursive: true, mode: 0o700 });
    const postgresArgs = ["-D", data, "-h", "127.0.0.1", "-p", String(config.postgresPort)],
      [launchCommand, launchArgs] =
        this.#ports.spawn === spawn
          ? await windowsPostgresLaunch(binary, postgresArgs, this.#ports.platform, this.#host)
          : [binary, postgresArgs],
      useMinimalWindowsEnv = this.#ports.platform === "win32" && launchCommand === "powershell.exe";
    return this.#spawnUntilReady(
      "postgres",
      launchCommand,
      launchArgs,
      useMinimalWindowsEnv ? minimalWindowsPowerShellEnv() : {},
      /database system is ready to accept connections/u,
      30_000,
      undefined,
      undefined,
      useMinimalWindowsEnv,
    );
  }

  /**
   * A data directory initialized before password authentication allowed every local process in with
   * `trust`. Set the postgres role's password with the bundled postgres in single-user mode — the
   * runtime ships no psql — then rewrite the trust lines to scram-sha-256. Single-user mode does not
   * use pg_hba.conf, so the statement runs before any password is required. No trust branch survives,
   * so a failed migration fails the start instead of leaving an open database.
   */
  async #hardenPostgresAuthentication(binary: string, data: string): Promise<void> {
    const hba = path.join(data, "pg_hba.conf");
    if (!existsSync(hba) || !postgresHbaUsesTrust(readFileSync(hba, "utf8"))) return;
    const password = this.#postgresPassword(),
      applied = "harness-postgres-password-applied",
      sql = [
        `ALTER ROLE postgres WITH PASSWORD '${password.replaceAll("'", "''")}';`,
        `SELECT '${applied}' FROM pg_authid WHERE rolname = 'postgres' AND rolpassword LIKE 'SCRAM-SHA-256$%';`,
        "",
      ].join("\n");
    let result: Awaited<ReturnType<ManagedRbacHost["runProcessExitAsync"]>>;
    try {
      const singleArgs = ["--single", "-D", data, "postgres"],
        [launchCommand, launchArgs] =
          this.#ports.spawn === spawn
            ? await windowsPostgresLaunch(binary, singleArgs, this.#ports.platform, this.#host)
            : [binary, singleArgs],
        launchEnv =
          this.#ports.platform === "win32" && launchCommand === "powershell.exe"
            ? minimalWindowsPowerShellEnv()
            : undefined;
      result = await this.#host.runProcessExitAsync(launchCommand, launchArgs, undefined, launchEnv, sql, undefined, {
        timeoutMs: identityHealthProbePolicy.defaultValue.postgresPasswordTimeoutMs,
      });
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error ? String(error.code) : "unknown error";
      throw managedRbacError(
        "rbac_postgres_password_failed",
        `The bundled postgres could not run in single-user mode (${code}).`,
      );
    }
    // Single-user mode reports SQL errors but still exits 0, and its error output can echo the
    // statement (including the password). Read the sentinel row instead of trusting the exit code,
    // and keep stderr out of the thrown message.
    if (!result.stdout.includes(applied) || /(?:^|\n)[^\n]*\b(?:ERROR|FATAL):/u.test(result.stderr))
      throw managedRbacError(
        "rbac_postgres_password_failed",
        "Setting the PostgreSQL password with the bundled postgres failed; trust authentication was left in place.",
      );
    const hardened = hardenPostgresHba(readFileSync(hba, "utf8"));
    if (postgresHbaUsesTrust(hardened))
      throw managedRbacError(
        "rbac_postgres_auth_insecure",
        "Could not remove trust authentication from the PostgreSQL data directory.",
      );
    /* @gate-identity non-state/environment-io.7e05d05bacdd5d95 */ writeFileSync(hba, hardened, { mode: 0o600 });
    chmodSync(hba, 0o600);
  }

  /**
   * Keycloak binds HTTP and HTTPS to one host, and that host stays loopback: the center keeps
   * reaching it over loopback HTTP. A listener is this process passing TLS connections through to
   * Keycloak's loopback HTTPS port, so the listen address carries HTTPS and nothing else.
   */
  async #startKeycloak(): Promise<void> {
    const active = this.#readiness.get("keycloak");
    if (active) return active;
    const config = this.#readManagedConfig(),
      { listener } = config,
      httpPort = new URL(config.url).port,
      javaHome = javaHomePath(this.#root, this.#ports.platform),
      kc = managedExecutable(this.#root, "runtime/keycloak/bin/kc.sh", this.#ports.platform);
    if (listener) {
      const problem = listenerMaterialProblem(listener, this.#host.validateCertificateNames);
      if (problem === "exposed_key")
        throw new ListenerKeyExposedError(
          "The listener's private key must be present and readable only by its owner (chmod 600).",
        );
      if (problem !== undefined)
        throw managedRbacError(
          "rbac_listener_invalid",
          "The listener certificate or private key is missing, corrupted, or mismatched.",
        );
    }
    await this.#closingPassthrough;
    await this.#stopKeycloakOrphan(config);
    const httpsPort = listener ? (await availableLoopbackPorts())[0] : undefined,
      passthrough = listener ? await listenPassthrough(listener, httpsPort!) : undefined;
    if (this.#stopping) {
      await this.#closePassthrough(passthrough);
      return;
    }
    try {
      return this.#spawnUntilReady(
        "keycloak",
        kc,
        [
          "start",
          "--http-enabled=true",
          // A fixed hostname is the issuer of every token, whichever address the request arrived on.
          listener ? `--hostname=${managedRbacListenerUrl(listener)}` : "--hostname-strict=false",
          "--import-realm",
          "--health-enabled=true",
        ],
        {
          ...process.env,
          JAVA_HOME: javaHome,
          KC_HTTP_HOST: "127.0.0.1",
          KC_HTTP_PORT: httpPort,
          KC_HTTP_MANAGEMENT_HOST: "127.0.0.1",
          KC_HTTP_MANAGEMENT_PORT: String(config.managementPort),
          KC_CACHE: "local",
          KC_DB: "postgres",
          KC_DB_URL: `jdbc:postgresql://127.0.0.1:${config.postgresPort}/postgres`,
          KC_DB_USERNAME: "postgres",
          KC_DB_PASSWORD: this.#postgresPassword(),
          KC_BOOTSTRAP_ADMIN_USERNAME: "harness-bootstrap",
          KC_BOOTSTRAP_ADMIN_PASSWORD: readOrCreateSecret(path.join(this.#root, "bootstrap-admin-password")),
          ...(listener
            ? {
                KC_HTTPS_PORT: String(httpsPort),
                ...managedKeycloakListenerEnvironment(listener, this.#ports.platform),
              }
            : {}),
        },
        /Keycloak .* started in/u,
        this.#ports.platform === "win32" ? 120_000 : 60_000,
        path.join(this.#root, "runtime", "keycloak"),
        passthrough
          ? () => {
              void this.#closePassthrough(passthrough);
            }
          : undefined,
      );
    } catch (error) {
      // The spawn itself failed before the termination path existed; release the listener now.
      await this.#closePassthrough(passthrough);
      throw error;
    }
  }

  /** Registers the live child; #spawnUntilReady's terminate() owns every exit/error cleanup. */
  #track(name: ManagedChild, child: ChildProcess): void {
    this.#children.set(name, child);
    if (name === "keycloak" && this.#ports.platform === "win32") this.#keycloakCleanupPending = true;
  }

  async #stopKeycloakOrphan(config: ManagedRbacConfig): Promise<void> {
    const httpPort = Number(new URL(config.url).port),
      managementPort = Number(config.managementPort);
    if (!Number.isSafeInteger(httpPort) || !Number.isSafeInteger(managementPort))
      throw managedRbacError("rbac_config_invalid", "Managed Keycloak is missing its configured listener ports.");
    const javaHome = javaHomePath(this.#root, this.#ports.platform),
      java = path.join(javaHome, "bin", this.#ports.platform === "win32" ? "java.exe" : "java"),
      keycloakHome = path.join(this.#root, "runtime", "keycloak");
    await stopManagedKeycloakOrphan({
      host: this.#host,
      root: this.#root,
      java,
      keycloakHome,
      ports: [httpPort, managementPort],
      platform: this.#ports.platform,
    });
    this.#keycloakCleanupPending = false;
  }

  /**
   * A managed service is daemon-owned infrastructure: once it has been ready, its exit is an
   * incident rather than the end of the daemon's interest in it. Restart it in this daemon and
   * record the exit plus every attempt in the lifecycle log. An exit before the first readiness is
   * a failed start and stays with the caller that asked for it.
   */
  #childExited(name: ManagedChild, exitCode: number | null, signal: NodeJS.Signals | null): void {
    if (!this.#supervised.delete(name) || this.#stopping) return;
    this.#ports.recordLifecycle?.({ event: "rbac_child_exited", service: name, exitCode, signal });
    this.#scheduleRestart(name);
  }

  #scheduleRestart(name: ManagedChild): void {
    if (this.#restartTimer !== null || this.#stopping) return;
    const attempt = this.#restartAttempts++,
      delayMs = Math.min(1_000 * 2 ** Math.min(attempt, 5), 30_000);
    this.#ports.recordLifecycle?.({ event: "rbac_restart_scheduled", service: name, delayMs, attempt });
    const timer = setTimeout(() => {
      this.#restartTimer = null;
      void this.#restartManaged(name);
    }, delayMs);
    timer.unref();
    this.#restartTimer = timer;
  }

  async #restartManaged(name: ManagedChild): Promise<void> {
    const config = this.#readConfigIfPresent();
    if (this.#stopping || config?.mode !== "managed" || config.stopped) return;
    const restart = this.#lifecycle.then(async () => {
      if (this.#stopping) return;
      await this.start();
    });
    this.#lifecycle = restart.catch(consumeKnownError);
    try {
      await restart;
      if (!this.#stopping) this.#ports.recordLifecycle?.({ event: "rbac_restart", service: name, ok: true });
    } catch (error) {
      this.#ports.recordLifecycle?.({
        event: "rbac_restart",
        service: name,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
      // The failure is surfaced above and retried below; it is not rethrown to the daemon.
      consumeKnownError(error);
      this.#scheduleRestart(name);
    }
  }

  #cancelRestart(): void {
    if (this.#restartTimer === null) return;
    clearTimeout(this.#restartTimer);
    this.#restartTimer = null;
  }

  #spawnUntilReady(
    name: ManagedChild,
    command: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
    readyPattern: RegExp,
    timeoutMs: number,
    cwd?: string,
    // Runs once on every termination the supervisor owns (exit, or an error with no exit), before
    // the next start may claim the same resources (e.g. the Keycloak TLS passthrough listener).
    onTerminate?: () => void,
    replaceEnv = false,
  ): Promise<void> {
    const logs = path.join(this.#root, "logs");
    /* @gate-identity non-state/environment-io.17c06ba5fde6715a */ mkdirSync(logs, { recursive: true, mode: 0o700 });
    // Opened here rather than lazily by the stream: a log that cannot be opened fails this start,
    // instead of surfacing later as an unhandled stream error once the directory is gone.
    const logFile = path.join(logs, `${name}.log`),
      log = /* @gate-identity non-state/environment-io.22a7d1ac88b4e2e2 */ createWriteStream(logFile, {
        fd: /* @gate-identity non-state/environment-io.4686678adb8578e2 */ openSync(logFile, "a"),
      });
    let settleReady: (() => void) | null = null,
      settleError: ((error: Error) => void) | null = null,
      observed = "",
      ready = false,
      terminated = false;
    const readiness = new Promise<void>((resolve, reject) => {
        settleReady = resolve;
        settleError = reject;
      }),
      [launchCommand, launchArgs] = windowsBatchLaunch(command, args, this.#ports.platform),
      child = this.#ports.spawn(launchCommand, launchArgs, {
        env: replaceEnv ? env : { ...process.env, ...env },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        ...(name === "keycloak" && this.#ports.platform !== "win32" ? { detached: true } : {}),
        ...(cwd ? { cwd } : {}),
      }),
      processGroup = name === "keycloak" && this.#ports.platform !== "win32" ? child.pid : undefined,
      timer = setTimeout(() => {
        signalChild(child, "SIGTERM", processGroup, this.#ports.platform);
        settleError?.(managedRbacError("rbac_start_timeout", `${name} was not ready within ${timeoutMs}ms.`));
      }, timeoutMs),
      observe = (chunk: Buffer | string) => {
        const text = chunk.toString();
        log.write(text);
        observed = `${observed}${text}`.slice(-8_192);
        if (!readyPattern.test(observed)) return;
        clearTimeout(timer);
        ready = true;
        this.#supervised.add(name);
        this.#restartAttempts = 0;
        settleReady?.();
      },
      // One termination path for both events and for a spawn error that never emits exit: a child
      // that failed before readiness settles its start, and a ready child hands itself to the
      // supervisor. Leaving a rejected readiness in the map would poison every later start.
      terminate = (code: number | null, signal: NodeJS.Signals | null, error?: Error): void => {
        if (terminated) return;
        terminated = true;
        clearTimeout(timer);
        if (processGroup !== undefined) {
          signalProcessGroup(processGroup, "SIGTERM");
          signalProcessGroup(processGroup, "SIGKILL");
        }
        log.end();
        onTerminate?.();
        this.#children.delete(name);
        this.#readiness.delete(name);
        if (!ready) {
          const detail = formatProcessFailureOutput(observed);
          settleError?.(
            error ??
              managedRbacError(
                "rbac_process_failed",
                detail
                  ? `${name} exited before readiness (code ${String(code)}, signal ${String(signal)}): ${detail}`
                  : `${name} exited before readiness (code ${String(code)}, signal ${String(signal)}).`,
              ),
          );
        }
        this.#childExited(name, code, signal);
      };
    child.stdout?.on("data", observe);
    child.stderr?.on("data", observe);
    child.once("error", (error) => terminate(null, null, error));
    child.once("exit", (code, signal) => terminate(code, signal));
    this.#track(name, child);
    this.#readiness.set(name, readiness);
    return readiness;
  }

  async #waitUntilReady(): Promise<Record<string, unknown>> {
    let result: Record<string, unknown> = { status: "not_checked" },
      transportFailure: unknown = null;
    const budget = identityHealthProbePolicy.defaultValue;
    const attempts =
      this.#ports.platform === "win32" ? budget.readinessAttempts.win32 : budget.readinessAttempts.default;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const healthAttempt = await healthReadinessAttempt(() => this.health());
      if ("transportFailure" in healthAttempt) {
        transportFailure = healthAttempt.transportFailure;
      } else {
        result = healthAttempt.result;
        transportFailure = null;
        if (result.ready === true) return result;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, budget.probeIntervalMs));
    }
    if (transportFailure)
      throw Object.assign(
        new Error("Keycloak realm health could not be reached before the readiness deadline.", {
          cause: transportFailure,
        }),
        { code: "rbac_health_failed" },
      );
    throw managedRbacError(
      "rbac_health_failed",
      `Keycloak realm health returned HTTP ${String(result.status)} after ${String(attempts * budget.probeIntervalMs)}ms.`,
    );
  }

  async #centerAdminContext(config: ManagedRbacManagedConfig): Promise<{
    readonly accessToken: string;
    readonly adapter: KeycloakPolicyAdapter;
  }> {
    const tokenResponse = await this.#ports.fetch(
      `${config.url}/realms/${encodeURIComponent(config.realm)}/protocol/openid-connect/token`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: config.clientId,
          client_secret: readFileSync(path.join(this.#root, "center-client-secret"), "utf8").trim(),
        }),
      },
    );
    if (!tokenResponse.ok)
      throw managedRbacError("rbac_policy_sync_failed", `Keycloak center token returned HTTP ${tokenResponse.status}.`);
    const payload = (await tokenResponse.json()) as { readonly access_token?: unknown };
    if (typeof payload.access_token !== "string" || !payload.access_token)
      throw managedRbacError("rbac_policy_sync_failed", "Keycloak center token response omitted access_token.");
    return {
      accessToken: payload.access_token,
      adapter: new KeycloakPolicyAdapter(
        {
          url: config.url,
          realm: config.realm,
          resourceServerClientId: config.clientId,
          onLegacyRoleMigration: (receipt) => this.#ports.auditLegacyRoleMigration?.(receipt),
        },
        this.#ports.fetch,
      ),
    };
  }

  /**
   * Synchronizes realm policy using the center service account after initial bootstrap.
   * Runs as the center's own service account: the one-time bootstrap password is gone once an administrator exists.
   */
  async #syncRealm(): Promise<void> {
    const config = this.#readManagedConfig(),
      { accessToken, adapter } = await this.#centerAdminContext(config);
    await adapter.syncBasePolicy(accessToken, await this.#ports.readArtifactActionScopes());
    await adapter.syncLoginClients(accessToken);
    await alignSessionLifetime({ url: config.url, realm: config.realm, accessToken }, this.#ports.fetch);
  }

  async #configureExternal(request: ManagedRbacRequest): Promise<Record<string, unknown>> {
    let urlValue = request.url,
      realm = request.realm,
      clientId = request.clientId,
      clientSecret = request.clientSecret;
    if (request.authority && request.secret) {
      const issuer = new URL(request.authority),
        match = /\/realms\/([^/]+)\/?$/u.exec(issuer.pathname);
      if (match) {
        realm = decodeURIComponent(match[1]);
        issuer.pathname = issuer.pathname.slice(0, match.index) || "/";
        issuer.search = "";
        issuer.hash = "";
        urlValue = issuer.toString().replace(/\/$/u, "");
        clientId = "harness-center";
        clientSecret = request.secret;
      }
    }
    if (!urlValue || !realm || !clientId || !clientSecret?.trim())
      throw managedRbacError(
        "rbac_external_config_incomplete",
        "External mode requires an issuer authority and a write-only secret.",
      );
    if (clientId !== "harness-center")
      throw managedRbacError("rbac_external_client_invalid", "The fleet resource server must be harness-center.");
    const url = new URL(urlValue);
    if (url.protocol !== "https:" && url.hostname !== "127.0.0.1" && url.hostname !== "localhost")
      throw managedRbacError("rbac_external_url_insecure", "External Keycloak must use HTTPS unless it is loopback.");
    const normalizedUrl = url.toString().replace(/\/$/u, ""),
      probe = await this.#ports.fetch(`${normalizedUrl}/realms/${encodeURIComponent(realm)}`);
    if (!probe.ok)
      throw managedRbacError(
        "rbac_external_probe_failed",
        `External Keycloak realm probe returned HTTP ${probe.status}; configuration was not changed.`,
      );
    const tokenResponse = await this.#ports.fetch(
      `${normalizedUrl}/realms/${encodeURIComponent(realm)}/protocol/openid-connect/token`,
      {
        method: "POST",
        redirect: "error",
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: clientId,
          client_secret: clientSecret.trim(),
        }),
      },
    );
    if (!tokenResponse.ok)
      throw managedRbacError(
        "rbac_external_credentials_rejected",
        "External Keycloak rejected the center credentials; configuration was not changed.",
      );
    let token: { readonly access_token?: unknown };
    try {
      token = (await tokenResponse.json()) as { readonly access_token?: unknown };
    } catch {
      throw managedRbacError(
        "rbac_external_credentials_rejected",
        "External Keycloak returned an invalid service token response; configuration was not changed.",
      );
    }
    if (!token || typeof token.access_token !== "string" || !token.access_token)
      throw managedRbacError(
        "rbac_external_credentials_rejected",
        "External Keycloak omitted the service token; configuration was not changed.",
      );
    // Check the administration read used by first-admin bootstrap before persisting either value.
    const admin = await this.#ports.fetch(`${normalizedUrl}/admin/realms/${encodeURIComponent(realm)}/users?max=1`, {
      headers: { authorization: `Bearer ${token.access_token}` },
      redirect: "error",
    });
    if (!admin.ok)
      throw managedRbacError(
        "rbac_external_credentials_rejected",
        "The center credentials cannot administer the realm; configuration was not changed.",
      );
    /* @gate-identity state-store/runtime-instance.authorization-configuration */ mkdirSync(this.#root, {
      recursive: true,
      mode: 0o700,
    });
    const secretFile = path.join(this.#root, "center-client-secret");
    /* @gate-identity state-store/runtime-instance.authorization-configuration */ writeFileSync(
      secretFile,
      clientSecret.trim(),
      {
        mode: 0o600,
      },
    );
    chmodSync(secretFile, 0o600);
    this.#writeConfig({
      schema: "harness-managed-rbac/v1",
      mode: "external",
      url: normalizedUrl,
      realm,
      clientId,
      versions: managedRbacVersions,
    });
    return { ok: true, command: "rbac-configure", mode: "external", url: normalizedUrl, realm };
  }

  #requireRunningManagedServices(): void {
    if (!this.#children.has("postgres") || !this.#children.has("keycloak"))
      throw managedRbacError(
        "rbac_not_running",
        "Relocation requires the managed PostgreSQL and Keycloak services to be running.",
      );
  }

  async #stopKeycloakForRelocation(): Promise<void> {
    this.#stopping = true;
    this.#cancelRestart();
    await this.#stopChild("keycloak");
    this.#stopping = false;
  }

  async #restartKeycloakAfterRelocation(): Promise<void> {
    this.#stopping = false;
    await this.#startKeycloak();
    await this.#waitUntilReady();
  }

  async #runKeycloakCli(args: readonly string[], config: ManagedRbacManagedConfig): Promise<void> {
    const keycloakHome = path.join(this.#root, "runtime", "keycloak"),
      javaHome = javaHomePath(this.#root, this.#ports.platform),
      keycloak = managedExecutable(this.#root, "runtime/keycloak/bin/kc.sh", this.#ports.platform),
      environment: NodeJS.ProcessEnv = {
        ...process.env,
        JAVA_HOME: javaHome,
        KC_DB: "postgres",
        KC_DB_URL: `jdbc:postgresql://127.0.0.1:${config.postgresPort}/postgres`,
        KC_DB_USERNAME: "postgres",
        KC_DB_PASSWORD: this.#postgresPassword(),
        KC_BOOTSTRAP_ADMIN_USERNAME: "harness-bootstrap",
        KC_BOOTSTRAP_ADMIN_PASSWORD: readOrCreateSecret(path.join(this.#root, "bootstrap-admin-password")),
      },
      [command, commandArgs] = windowsBatchLaunch(keycloak, args, this.#ports.platform),
      result = await this.#host.runProcessExitAsync(
        command,
        commandArgs,
        keycloakHome,
        environment,
        undefined,
        undefined,
        { timeoutMs: relocationCliTimeoutMs, maxBuffer: 16 * 1024 * 1024 },
      );
    if (result.exitCode !== 0)
      throw managedRbacError("rbac_relocation_cli_failed", `Keycloak ${args[0]} exited with code ${result.exitCode}.`);
  }

  async #backup(request: ManagedRbacRequest): Promise<Record<string, unknown>> {
    if (!request.backupDir) throw managedRbacError("rbac_backup_dir_required", "Backup requires --backup-dir.");
    if (existsSync(request.backupDir))
      throw managedRbacError("rbac_backup_exists", "Backup destination already exists.");
    /* @gate-identity state-store/runtime-instance.authorization-configuration */ mkdirSync(request.backupDir, {
      recursive: true,
      mode: 0o700,
    });
    const output = path.join(request.backupDir, "keycloak-data.tar.gz"),
      wasRunning = this.#children.size > 0;
    if (wasRunning) await this.#stopManagedChildren();
    try {
      this.#execute("tar", ["-czf", output, "-C", path.join(this.#root, "data"), "postgres"]);
      /* @gate-identity state-store/runtime-instance.authorization-configuration */ writeFileSync(
        path.join(request.backupDir, "manifest.json"),
        `${JSON.stringify(this.#readManagedConfig(), null, 2)}\n`,
        { mode: 0o600 },
      );
    } finally {
      if (wasRunning) {
        await this.start();
        await this.#waitUntilReady();
      }
    }
    return { ok: true, command: "rbac-backup", backupDir: request.backupDir, bytes: statSync(output).size };
  }

  async #restore(request: ManagedRbacRequest): Promise<Record<string, unknown>> {
    if (!request.backupDir) throw managedRbacError("rbac_backup_dir_required", "Restore requires --backup-dir.");
    const input = path.join(request.backupDir, "keycloak-data.tar.gz"),
      manifest = path.join(request.backupDir, "manifest.json"),
      data = path.join(this.#root, "data"),
      postgresData = path.join(data, "postgres");
    if (!existsSync(input) || !existsSync(manifest))
      throw managedRbacError("rbac_backup_invalid", "Backup must contain keycloak-data.tar.gz and manifest.json.");
    const backupConfig = JSON.parse(readFileSync(manifest, "utf8")) as ManagedRbacConfig;
    if (JSON.stringify(backupConfig.versions) !== JSON.stringify(this.#readManagedConfig().versions))
      throw managedRbacError(
        "rbac_backup_version_mismatch",
        "Backup runtime versions do not match the installed runtime.",
      );
    await this.#stopManagedChildren();
    /* @gate-identity state-store/runtime-instance.authorization-configuration */ rmSync(postgresData, {
      recursive: true,
      force: true,
    });
    /* @gate-identity state-store/runtime-instance.authorization-configuration */ mkdirSync(data, {
      recursive: true,
      mode: 0o700,
    });
    this.#execute("tar", ["-xzf", input, "-C", data]);
    await this.start();
    await this.#waitUntilReady();
    return { ok: true, command: "rbac-restore", backupDir: request.backupDir };
  }

  #readConfig(): ManagedRbacConfig {
    const file = path.join(this.#root, "config.json");
    if (!existsSync(file))
      throw managedRbacError("rbac_not_configured", "Run ha bootstrap or configure an external Keycloak first.");
    return JSON.parse(readFileSync(file, "utf8")) as ManagedRbacConfig;
  }

  #readConfigIfPresent(): ManagedRbacConfig | undefined {
    const file = path.join(this.#root, "config.json");
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as ManagedRbacConfig) : undefined;
  }

  #readManagedConfig(): ManagedRbacManagedConfig {
    const config = this.#readConfig();
    if (config.mode !== "managed" || !config.postgresPort || !config.managementPort)
      throw managedRbacError("rbac_managed_config_invalid", "Managed RBAC configuration is missing service ports.");
    return config as ManagedRbacManagedConfig;
  }

  #writeConfig(config: ManagedRbacConfig): void {
    /* @gate-identity state-store/runtime-instance.authorization-configuration */ mkdirSync(this.#root, {
      recursive: true,
      mode: 0o700,
    });
    this.#ports.onListenerWriteStage?.("config");
    const file = path.join(this.#root, "config.json"),
      temporary = `${file}.tmp`;
    /* @gate-identity state-store/runtime-instance.authorization-configuration */ writeFileSync(
      temporary,
      `${JSON.stringify(config, null, 2)}\n`,
      { mode: 0o600 },
    );
    chmodSync(temporary, 0o600);
    /* @gate-identity state-store/runtime-instance.authorization-configuration */ renameSync(temporary, file);
  }
}

export function managedRbacSessionStore(
  userRoot: string,
  issuer: string,
  realm: string,
): {
  readonly read: () => string | undefined;
  readonly write: (value: string) => void;
  readonly delete: () => void;
  readonly retireBootstrap: () => void;
  readonly withLock: <T>(operation: () => Promise<T>) => Promise<T>;
} {
  const root = path.join(userRoot, "rbac"),
    key = createHash("sha256")
      .update(JSON.stringify([issuer, realm]))
      .digest("hex"),
    directory = path.join(root, "oidc-sessions"),
    file = path.join(directory, `${key}.json`),
    lockFile = `${file}.lock`,
    legacyFile = path.join(root, "oidc-session.json");
  return {
    // A pre-keyed edge kept one session at this path. Read it until the first
    // successful keyed write so reopening an old edge cannot silently sign it
    // out. The issuer is validated by OIDC session use after this read.
    read: () =>
      existsSync(file)
        ? readFileSync(file, "utf8")
        : existsSync(legacyFile)
          ? readFileSync(legacyFile, "utf8")
          : undefined,
    write: (value) => {
      /* @gate-identity state-store/runtime-instance.authorization-session */ mkdirSync(directory, {
        recursive: true,
        mode: 0o700,
      });
      const temporary = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
      try {
        /* @gate-identity state-store/runtime-instance.authorization-session */ writeFileSync(temporary, value, {
          mode: 0o600,
        });
        /* @gate-identity state-store/runtime-instance.authorization-session */ renameSync(temporary, file);
      } catch (error) {
        /* @gate-identity state-store/runtime-instance.authorization-session */ rmSync(temporary, { force: true });
        throw error;
      }
      chmodSync(file, 0o600);
      /* @gate-identity state-store/runtime-instance.authorization-session */ rmSync(legacyFile, { force: true });
    },
    delete: () => {
      /* @gate-identity state-store/runtime-instance.authorization-session */ rmSync(file, { force: true });
      /* @gate-identity state-store/runtime-instance.authorization-session */ rmSync(legacyFile, { force: true });
    },
    retireBootstrap: () =>
      /* @gate-identity state-store/runtime-instance.authorization-session */ rmSync(
        path.join(root, "bootstrap-admin-password"),
        {
          force: true,
        },
      ),
    withLock: (operation) => withSessionFileLock(lockFile, operation),
  };
}

export function managedRbacListenerUrl(listener: Pick<ManagedRbacListener, "hostname" | "port">): string {
  return `https://${listener.hostname}:${listener.port}`;
}

interface PassthroughListener {
  readonly close: () => Promise<void>;
}

function listenPassthrough(listener: ManagedRbacListener, httpsPort: number): Promise<PassthroughListener> {
  const sockets = new Set<Socket>(),
    track = (socket: Socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    },
    server = createServer((client) => {
      const keycloak = connect(httpsPort, "127.0.0.1");
      track(client);
      track(keycloak);
      client.pipe(keycloak).pipe(client);
      client.on("error", () => keycloak.destroy());
      keycloak.on("error", () => client.destroy());
    });
  return new Promise((resolve, reject) => {
    server.once("error", (error) =>
      reject(
        managedRbacError(
          "rbac_listener_unavailable",
          `Could not listen on ${listener.address}:${listener.port}: ${error.message}`,
        ),
      ),
    );
    server.listen(listener.port, listener.address, () =>
      resolve({
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            for (const socket of sockets) socket.destroy();
          }),
      }),
    );
  });
}

export function artifactManifest(platform: SupportedPlatform): readonly Artifact[] {
  const [os, arch] = platform.split("-") as ["darwin" | "linux" | "win32", "arm64" | "x64"],
    windows = os === "win32",
    adoptiumOs = windows ? "windows" : os === "darwin" ? "mac" : "linux",
    // Zonky does not publish Windows arm64. Windows arm64 runs the amd64 bundle under system emulation.
    adoptiumArch = windows ? "x64" : arch === "arm64" ? "aarch64" : "x64",
    zonkyPlatform = windows ? "windows" : os === "darwin" ? "darwin" : "linux",
    zonkyArch = windows ? "amd64" : arch === "arm64" ? "arm64v8" : "amd64",
    zonkyArtifact = `embedded-postgres-binaries-${zonkyPlatform}-${zonkyArch}`,
    zonkyBase = `https://repo1.maven.org/maven2/io/zonky/test/postgres/${zonkyArtifact}/${managedRbacVersions.postgres}/${zonkyArtifact}-${managedRbacVersions.postgres}.jar`,
    temurinBase = `https://api.adoptium.net/v3/binary/version/jdk-${encodeURIComponent(managedRbacVersions.java)}/${adoptiumOs}/${adoptiumArch}/jre/hotspot/normal/eclipse`;
  return [
    {
      name: "keycloak",
      url: `https://github.com/keycloak/keycloak/releases/download/${managedRbacVersions.keycloak}/keycloak-${managedRbacVersions.keycloak}.${windows ? "zip" : "tar.gz"}`,
      checksumUrl: `https://api.github.com/repos/keycloak/keycloak/releases/tags/${managedRbacVersions.keycloak}`,
      algorithm: "sha256",
      checksumFormat: "github-release",
      archive: windows ? "zip" : "tar.gz",
    },
    {
      name: "java",
      url: temurinBase,
      checksumUrl: temurinBase.replace("/binary/", "/checksum/"),
      algorithm: "sha256",
      checksumFormat: "raw",
      archive: windows ? "zip" : "tar.gz",
    },
    {
      name: "postgres",
      url: zonkyBase,
      checksumUrl: `${zonkyBase}.sha256`,
      algorithm: "sha256",
      checksumFormat: "raw",
      archive: "jar-txz",
    },
  ];
}

function publishedDigest(artifact: Artifact, body: string): string | undefined {
  if (artifact.checksumFormat === "raw") return body.trim().split(/\s+/u)[0]?.toLowerCase();
  const release = JSON.parse(body) as {
      readonly assets?: readonly { readonly name?: string; readonly digest?: string }[];
    },
    filename = new URL(artifact.url).pathname.split("/").at(-1),
    digest = release.assets?.find((asset) => asset.name === filename)?.digest;
  return digest?.startsWith(`${artifact.algorithm}:`)
    ? digest.slice(artifact.algorithm.length + 1).toLowerCase()
    : undefined;
}

function supportedPlatform(platform: NodeJS.Platform, arch: string): SupportedPlatform {
  const key = `${platform}-${arch}`;
  if (
    key === "darwin-arm64" ||
    key === "darwin-x64" ||
    key === "linux-x64" ||
    key === "win32-arm64" ||
    key === "win32-x64"
  )
    return key;
  throw managedRbacError(
    "rbac_platform_unsupported",
    `Managed RBAC supports macOS arm64/x64, Linux x64, and Windows x64/arm64 (x64 runtime on arm64); received ${key}. ` +
      "Configure an external OIDC/Keycloak authority instead: " +
      "ha bootstrap --mode external --authority <issuer-url> --secret-stdin < <protected-secret-file>.",
  );
}

function managedExecutable(root: string, relative: string, platform: NodeJS.Platform): string {
  const windowsRelative = relative.endsWith(".sh") ? relative.slice(0, -3) + ".bat" : `${relative}.exe`;
  return path.join(root, platform === "win32" ? windowsRelative : relative);
}

function windowsBatchLaunch(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform,
): readonly [string, readonly string[]] {
  if (platform !== "win32" || !command.toLowerCase().endsWith(".bat")) return [command, [...args]];
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`,
    commandLine = `& ${quote(command)} ${args.map(quote).join(" ")}`,
    encoded = Buffer.from(commandLine, "utf16le").toString("base64");
  return ["powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded]];
}

async function availableLoopbackPorts(): Promise<readonly [number, number, number]> {
  const first = createServer(),
    second = createServer(),
    third = createServer();
  try {
    const firstPort = await listenOnAvailableLoopbackPort(first),
      secondPort = await listenOnAvailableLoopbackPort(second),
      thirdPort = await listenOnAvailableLoopbackPort(third);
    return [firstPort, secondPort, thirdPort];
  } finally {
    if (first.listening) first.close();
    if (second.listening) second.close();
    if (third.listening) third.close();
  }
}

function listenOnAvailableLoopbackPort(server: ReturnType<typeof createServer>): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(managedRbacError("rbac_port_allocation_failed", "Could not allocate a loopback port."));
        return;
      }
      resolve(address.port);
    });
  });
}

async function digestFile(file: string, algorithm: "sha1" | "sha256"): Promise<string> {
  const digest = createHash(algorithm);
  await pipeline(createReadStream(file), digest);
  return digest.digest("hex");
}

function extractArtifact(
  archive: string,
  destination: string,
  format: Artifact["archive"],
  platform: NodeJS.Platform,
  execute: ManagedRbacHost["runProcessText"],
): void {
  const run = (command: string, args: readonly string[]) => {
    execute(command, args);
  };
  if (format === "tar.gz") return run("tar", ["-xzf", archive, "-C", destination]);
  if (format === "zip") return run("tar", ["-xf", archive, "-C", destination]);
  const unpacked = path.join(destination, "jar");
  /* @gate-identity non-state/environment-io.5af6638f0933b9a3 */ mkdirSync(unpacked, { recursive: true });
  run(
    platform === "win32" ? "tar" : "unzip",
    platform === "win32" ? ["-xf", archive, "-C", unpacked] : ["-q", archive, "-d", unpacked],
  );
  const txz = findFile(unpacked, ".txz");
  if (!txz) throw managedRbacError("rbac_archive_invalid", "PostgreSQL bundle does not contain a .txz archive.");
  run("tar", ["-xJf", txz, "-C", destination]);
  /* @gate-identity non-state/environment-io.3a20b668c42be8a5 */ rmSync(unpacked, { recursive: true, force: true });
}

function findFile(root: string, suffix: string): string | null {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const candidate = path.join(root, entry.name);
    if (entry.isDirectory()) {
      const nested = findFile(candidate, suffix);
      if (nested) return nested;
    } else if (entry.isFile() && entry.name.endsWith(suffix)) return candidate;
  }
  return null;
}

function flattenSingleDirectory(root: string): void {
  const entries = readdirSync(root, { withFileTypes: true }),
    directories = entries.filter((entry) => entry.isDirectory());
  if (entries.length !== 1 || directories.length !== 1 || existsSync(path.join(root, "bin"))) return;
  const child = path.join(root, directories[0]!.name);
  for (const entry of readdirSync(child)) {
    /* @gate-identity non-state/environment-io.0093cea5d2acccb9 */
    renameSync(path.join(child, entry), path.join(root, entry));
  }
  /* @gate-identity non-state/environment-io.020223a0282a302d */ rmSync(child, { recursive: true, force: true });
}

function javaHomePath(root: string, platform: NodeJS.Platform): string {
  const base = path.join(root, "runtime", "java");
  return platform === "darwin" && existsSync(path.join(base, "Contents", "Home"))
    ? path.join(base, "Contents", "Home")
    : base;
}

/** Whether any non-comment pg_hba.conf line accepts a connection without a password. */
function postgresHbaUsesTrust(hba: string): boolean {
  return hba.split(/\r?\n/u).some((line) => {
    const body = line.trim();
    if (body === "" || body.startsWith("#")) return false;
    const fields = body.split(/\s+/u),
      methodIndex = fields[0] === "local" ? 3 : 4;
    return (fields[0] === "local" || fields[0]?.startsWith("host") === true) && fields[methodIndex] === "trust";
  });
}

/** Rewrites only trust methods; reject, peer, certificate, and other operator choices stay as they are. */
function hardenPostgresHba(hba: string): string {
  return hba
    .split(/\r?\n/u)
    .map((line) => {
      const body = line.trim();
      if (body === "" || body.startsWith("#")) return line;
      const fields = body.split(/\s+/u),
        methodIndex = fields[0] === "local" ? 3 : 4;
      if (fields[0] !== "local" && fields[0]?.startsWith("host") !== true) return line;
      if (fields[methodIndex] !== "trust") return line;
      fields[methodIndex] = "scram-sha-256";
      return `${line.slice(0, line.length - line.trimStart().length)}${fields.join(" ")}`;
    })
    .join("\n");
}

function readOrCreateSecret(file: string): string {
  if (!existsSync(file))
    /* @gate-identity state-store/runtime-instance.authorization-configuration */ writeFileSync(
      file,
      randomBytes(24).toString("base64url"),
      { mode: 0o600 },
    );
  chmodSync(file, 0o600);
  return readFileSync(file, "utf8").trim();
}

function run(command: string, args: readonly string[], execute: ManagedRbacHost["runProcessText"]): void {
  try {
    execute(command, args);
  } catch (error) {
    throw managedRbacError(
      "rbac_process_failed",
      `${command} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function signalChild(
  child: ChildProcess,
  signal: NodeJS.Signals,
  processGroup: number | undefined,
  platform: NodeJS.Platform,
): void {
  if (processGroup !== undefined && platform !== "win32") signalProcessGroup(processGroup, signal);
  else child.kill(signal);
}

function signalProcessGroup(processGroup: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-processGroup, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

function formatProcessFailureOutput(observed: string): string {
  const cleaned = observed
    .replace(/^#< CLIXML\r?\n?/u, "")
    .replace(/<[^>]+>/gu, " ")
    .replaceAll("_x000D__x000A_", " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!cleaned) return "";
  return cleaned.length > 512 ? `...${cleaned.slice(-512)}` : cleaned;
}

function managedRbacError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

async function healthReadinessAttempt(
  health: () => Promise<Record<string, unknown>>,
): Promise<{ readonly result: Record<string, unknown> } | { readonly transportFailure: unknown }> {
  try {
    return { result: await health() };
  } catch (error) {
    if (transientTransportFailure(error)) return { transportFailure: error };
    throw error;
  }
}

/** The administration console of one Keycloak realm, served from the address a browser reaches. */
export function keycloakConsoleUrl(browserUrl: string, realm: string): string {
  return `${browserUrl.replace(/\/$/u, "")}/admin/${encodeURIComponent(realm)}/console/`;
}
