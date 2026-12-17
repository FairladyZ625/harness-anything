import { useEffect, useMemo, useState } from "react";
import type { DecisionProviderRecord } from "@harness-anything/daemon/protocol";
import type {
  ResidentCeoApprovalGateMode,
  ResidentCeoConfigureInput,
  ResidentCeoExecutionPolicy,
  ResidentCeoProfileRead,
} from "../../api-client.ts";
import { t } from "../../i18n/index.tsx";
import { Button } from "../../components/primitives/Button.tsx";
import { Drawer } from "../../components/primitives/Drawer.tsx";
import { TextInput } from "../../components/primitives/TextInput.tsx";
import { ActionError } from "../../components/runtime/ActionError.tsx";

const TRUST_LEVELS = new Set(["delegation-only", "ha-operational", "ha-full-trusted"]);

function formatFallbacks(profile: ResidentCeoProfileRead | null) {
  return (profile?.fallbackRuntimeInstances ?? [])
    .map(({ runtimeInstanceId, model }) => (model ? `${runtimeInstanceId}:${model}` : runtimeInstanceId))
    .join(", ");
}

function parseFallbacks(text: string) {
  if (!text.trim()) return [];
  const rows = text.split(",").map((row) => row.trim());
  if (rows.length > 8 || rows.some((row) => !/^[^:,\s]+(?::[^,\s]+)?$/u.test(row))) return null;
  return rows.map((row) => {
    const separator = row.indexOf(":");
    return separator < 0
      ? { runtimeInstanceId: row }
      : { runtimeInstanceId: row.slice(0, separator), model: row.slice(separator + 1) };
  });
}

function formatTrustedSenders(profile: ResidentCeoProfileRead | null): string {
  return (profile?.trustedSenders ?? []).map((entry) => `${entry.personId}=${entry.trust}`).join(", ");
}

/** Parses `person=level` rows; returns null when any row is malformed so the drawer refuses to save. */
function parseTrustedSenders(text: string): readonly string[] | null {
  const rows = text
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const parsed = rows.map((row) => {
    const separator = row.indexOf("=");
    const personId = separator > 0 ? row.slice(0, separator).trim() : "";
    const trust = separator > 0 ? row.slice(separator + 1).trim() : "";
    return personId.length > 0 && TRUST_LEVELS.has(trust) ? `${personId}=${trust}` : null;
  });
  return parsed.every((entry): entry is string => entry !== null) ? parsed : null;
}

export interface ResidentCeoRuntimeInstanceOption {
  readonly instanceId: string;
  readonly providerId?: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly models: readonly string[];
  readonly defaultModel?: string;
}

export function ResidentCeoConfigDrawer({
  open,
  repoId,
  profile,
  instances,
  agentIds,
  decisionProviders,
  saving,
  savedNotice,
  error,
  onClose,
  onSave,
}: {
  readonly open: boolean;
  readonly repoId: string;
  readonly profile: ResidentCeoProfileRead | null;
  readonly instances: readonly ResidentCeoRuntimeInstanceOption[];
  readonly agentIds: readonly string[];
  readonly decisionProviders: readonly DecisionProviderRecord[];
  readonly saving: boolean;
  readonly savedNotice: boolean;
  readonly error: Error | null;
  readonly onClose: () => void;
  readonly onSave: (input: ResidentCeoConfigureInput) => void;
}) {
  const [instanceId, setInstanceId] = useState(profile?.runtimeInstanceId ?? "");
  const [fallbacks, setFallbacks] = useState(formatFallbacks(profile));
  const [model, setModel] = useState(profile?.model ?? "");
  const [heartbeatIntervalSec, setHeartbeatIntervalSec] = useState(String(profile?.heartbeatIntervalSec ?? 300));
  const [executionPolicy, setExecutionPolicy] = useState<ResidentCeoExecutionPolicy>(
    profile?.executionPolicy ?? "advisory-only",
  );
  const [defaultWorkId, setDefaultWorkId] = useState(profile?.defaultWorkId ?? "");
  const [defaultAgentId, setDefaultAgentId] = useState(profile?.defaultAgentId ?? "");
  const [autoApproveSendersText, setAutoApproveSendersText] = useState((profile?.autoApproveSenders ?? []).join(", "));
  const [trustedSendersText, setTrustedSendersText] = useState(formatTrustedSenders(profile));
  const [gateMode, setGateMode] = useState<ResidentCeoApprovalGateMode>(profile?.approvalGate?.mode ?? "off");
  const [gateProviderId, setGateProviderId] = useState(profile?.approvalGate?.providerId ?? "");
  const [gateMinConfidence, setGateMinConfidence] = useState(String(profile?.approvalGate?.minConfidence ?? 0.85));

  useEffect(() => {
    if (!open) return;
    setInstanceId(profile?.runtimeInstanceId ?? "");
    setFallbacks(formatFallbacks(profile));
    setModel(profile?.model ?? "");
    setHeartbeatIntervalSec(String(profile?.heartbeatIntervalSec ?? 300));
    setExecutionPolicy(profile?.executionPolicy ?? "advisory-only");
    setDefaultWorkId(profile?.defaultWorkId ?? "");
    setDefaultAgentId(profile?.defaultAgentId ?? "");
    setAutoApproveSendersText((profile?.autoApproveSenders ?? []).join(", "));
    setTrustedSendersText(formatTrustedSenders(profile));
    setGateMode(profile?.approvalGate?.mode ?? "off");
    setGateProviderId(profile?.approvalGate?.providerId ?? "");
    setGateMinConfidence(String(profile?.approvalGate?.minConfidence ?? 0.85));
  }, [open, profile]);

  const effectiveInstanceId = instanceId || profile?.runtimeInstanceId || "";
  const selectedInstance = instances.find((item) => item.instanceId === effectiveInstanceId);
  const models = useMemo(() => selectedInstance?.models ?? [], [selectedInstance?.models]);
  const selectedModel = useMemo(
    () =>
      model ||
      (profile !== null && profile.runtimeInstanceId === selectedInstance?.instanceId ? profile.model : "") ||
      selectedInstance?.defaultModel ||
      models[0] ||
      "",
    [model, profile, selectedInstance?.defaultModel, selectedInstance?.instanceId, models],
  );

  const trimmedHeartbeat = heartbeatIntervalSec.trim();
  const parsedHeartbeat = trimmedHeartbeat.length > 0 ? Number(trimmedHeartbeat) : Number.NaN;
  const heartbeatValid =
    Number.isSafeInteger(parsedHeartbeat) &&
    (parsedHeartbeat === 0 || (parsedHeartbeat >= 30 && parsedHeartbeat <= 86_400));
  const parsedMinConfidence = Number(gateMinConfidence);
  const confidenceValid =
    gateMode === "off" || (Number.isFinite(parsedMinConfidence) && parsedMinConfidence > 0 && parsedMinConfidence <= 1);
  const trustedSenders = parseTrustedSenders(trustedSendersText);
  const fallbackRuntimeInstances = parseFallbacks(fallbacks);
  const canSave =
    fallbackRuntimeInstances !== null &&
    Boolean(selectedInstance) &&
    Boolean(selectedModel) &&
    heartbeatValid &&
    confidenceValid &&
    trustedSenders !== null;

  const handleSubmit = () => {
    if (!canSave || !selectedInstance) return;
    const autoApproveSenders = autoApproveSendersText
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    onSave({
      repoId,
      runtimeInstanceId: selectedInstance.instanceId,
      model: selectedModel,
      ...(fallbackRuntimeInstances.length || profile?.fallbackRuntimeInstances?.length
        ? { fallbackRuntimeInstances }
        : {}),
      heartbeatIntervalSec: parsedHeartbeat,
      executionPolicy,
      defaultWorkId: defaultWorkId.trim() || null,
      defaultAgentId: defaultAgentId.trim() || null,
      autoApproveSenders,
      ...(trustedSenders !== null && (trustedSenders.length > 0 || (profile?.trustedSenders?.length ?? 0) > 0)
        ? { trustedSenders }
        : {}),
      gateMode,
      gateProviderId: gateProviderId.trim() || null,
      ...(gateMode !== "off" ? { gateMinConfidence: parsedMinConfidence } : {}),
    });
  };

  const selectClass =
    "min-w-0 rounded-sm border border-border bg-surface px-2 py-1 ui-meta text-text outline-none hover:border-border-strong focus-visible:border-accent";

  return (
    <Drawer open={open} onClose={onClose} ariaLabel={t("residentCeo.configuration")}>
      <div data-testid="resident-ceo-config-drawer" className="flex flex-col gap-4">
        <div className="flex items-center justify-between border-b border-border pb-2.5">
          <h2 className="ui-title font-semibold text-text">{t("residentCeo.configuration")}</h2>
          <Button variant="ghost" size="sm" testId="resident-ceo-config-close" onClick={onClose}>
            {t("residentCeo.closeConfig")}
          </Button>
        </div>

        {error ? <ActionError>{error.message}</ActionError> : null}
        {savedNotice ? (
          <p data-testid="resident-ceo-config-saved" className="ui-meta text-status-done">
            {t("residentCeo.configSaved")}
          </p>
        ) : null}

        <div className="flex flex-col gap-3">
          <label className="flex flex-col gap-1 ui-meta text-text-muted">
            {t("residentCeo.providerInstance")}
            <select
              data-testid="resident-ceo-config-instance"
              className={selectClass}
              value={effectiveInstanceId}
              onChange={(event) => {
                setInstanceId(event.target.value);
                setModel("");
              }}
            >
              <option value="">{t("residentCeo.chooseInstance")}</option>
              {instances.map((item) => (
                <option key={item.instanceId} value={item.instanceId}>
                  {item.providerId ? `${item.providerId} · ` : ""}
                  {item.name}
                </option>
              ))}
            </select>
          </label>

          <div className="flex flex-col gap-1">
            <label className="flex flex-col gap-1 ui-meta text-text-muted">
              {t("residentCeo.model")}
              <select
                data-testid="resident-ceo-config-model"
                className={selectClass}
                value={selectedModel}
                onChange={(event) => setModel(event.target.value)}
              >
                <option value="">{t("residentCeo.chooseModel")}</option>
                {models.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <p data-testid="resident-ceo-config-model-scope-hint" className="ui-micro text-text-faint">
              {t("residentCeo.modelScopeHint")}
            </p>
          </div>

          <div className="flex flex-col gap-1">
            <label className="flex flex-col gap-1 ui-meta text-text-muted">
              {t("residentCeo.fallbacks")}
              <TextInput
                label={t("residentCeo.fallbacks")}
                testId="resident-ceo-config-fallbacks"
                value={fallbacks}
                onChange={setFallbacks}
                mono
                placeholder="instance-b, instance-c:model"
              />
            </label>
            <p
              className={
                fallbackRuntimeInstances === null ? "ui-micro text-status-blocked" : "ui-micro text-text-faint"
              }
            >
              {fallbackRuntimeInstances === null ? t("residentCeo.fallbacksInvalid") : t("residentCeo.fallbacksHint")}
            </p>
          </div>

          <div className="flex flex-col gap-1">
            <label className="flex flex-col gap-1 ui-meta text-text-muted">
              {t("residentCeo.heartbeatInterval")}
              <TextInput
                type="number"
                label={t("residentCeo.heartbeatInterval")}
                value={heartbeatIntervalSec}
                mono
                onChange={setHeartbeatIntervalSec}
                testId="resident-ceo-config-heartbeat"
              />
            </label>
            <p data-testid="resident-ceo-config-heartbeat-hint" className="ui-micro text-text-faint">
              {t("residentCeo.heartbeatHint")}
            </p>
          </div>

          <div className="border-t border-border pt-3">
            <label className="flex flex-col gap-1 ui-meta text-text-muted">
              {t("residentCeo.executionPolicy")}
              <select
                data-testid="resident-ceo-config-policy"
                className={selectClass}
                value={executionPolicy}
                onChange={(event) => setExecutionPolicy(event.target.value as ResidentCeoExecutionPolicy)}
              >
                <option value="advisory-only">{t("residentCeo.policy.advisoryOnly")}</option>
                <option value="approval-gated">{t("residentCeo.policy.approvalGated")}</option>
              </select>
            </label>
          </div>

          <label className="flex flex-col gap-1 ui-meta text-text-muted">
            {t("residentCeo.defaultWorkId")}
            <TextInput
              label={t("residentCeo.defaultWorkId")}
              placeholder={t("residentCeo.defaultWorkPlaceholder")}
              value={defaultWorkId}
              mono
              onChange={setDefaultWorkId}
              testId="resident-ceo-config-default-work"
            />
          </label>

          <label className="flex flex-col gap-1 ui-meta text-text-muted">
            {t("residentCeo.defaultAgentId")}
            {agentIds.length > 0 ? (
              <select
                data-testid="resident-ceo-config-default-agent"
                className={selectClass}
                value={defaultAgentId}
                onChange={(event) => setDefaultAgentId(event.target.value)}
              >
                <option value="">{t("residentCeo.chooseDefaultAgent")}</option>
                {agentIds.map((agentId) => (
                  <option key={agentId} value={agentId}>
                    {agentId}
                  </option>
                ))}
              </select>
            ) : (
              <TextInput
                label={t("residentCeo.defaultAgentId")}
                placeholder={t("residentCeo.chooseDefaultAgent")}
                value={defaultAgentId}
                mono
                onChange={setDefaultAgentId}
                testId="resident-ceo-config-default-agent"
              />
            )}
          </label>

          <label className="flex flex-col gap-1 ui-meta text-text-muted">
            {t("residentCeo.autoApproveSenders")}
            <TextInput
              label={t("residentCeo.autoApproveSenders")}
              placeholder={t("residentCeo.autoApproveSendersPlaceholder")}
              value={autoApproveSendersText}
              mono
              onChange={setAutoApproveSendersText}
              testId="resident-ceo-config-allowlist"
            />
          </label>

          <div className="flex flex-col gap-1">
            <label className="flex flex-col gap-1 ui-meta text-text-muted">
              {t("residentCeo.trustedSenders")}
              <TextInput
                label={t("residentCeo.trustedSenders")}
                placeholder={t("residentCeo.trustedSendersPlaceholder")}
                value={trustedSendersText}
                mono
                onChange={setTrustedSendersText}
                testId="resident-ceo-config-trusted-senders"
              />
            </label>
            <p
              data-testid="resident-ceo-config-trusted-senders-hint"
              className={trustedSenders === null ? "ui-micro text-status-blocked" : "ui-micro text-text-faint"}
            >
              {trustedSenders === null ? t("residentCeo.trustedSendersInvalid") : t("residentCeo.trustedSendersHint")}
            </p>
          </div>

          <div className="flex flex-col gap-3 border-t border-border pt-3">
            <span className="font-mono ui-micro uppercase tracking-wide text-text-faint">
              {t("residentCeo.gateSection")}
            </span>

            <label className="flex flex-col gap-1 ui-meta text-text-muted">
              {t("residentCeo.gateMode")}
              <select
                data-testid="resident-ceo-config-gate-mode"
                className={selectClass}
                value={gateMode}
                onChange={(event) => setGateMode(event.target.value as ResidentCeoApprovalGateMode)}
              >
                <option value="off">{t("residentCeo.gateMode.off")}</option>
                <option value="secondary-guard">{t("residentCeo.gateMode.secondaryGuard")}</option>
                <option value="auto-promote">{t("residentCeo.gateMode.autoPromote")}</option>
              </select>
            </label>

            {gateMode !== "off" ? (
              <>
                <label className="flex flex-col gap-1 ui-meta text-text-muted">
                  {t("residentCeo.gateProvider")}
                  <select
                    data-testid="resident-ceo-config-gate-provider"
                    className={selectClass}
                    value={gateProviderId}
                    onChange={(event) => setGateProviderId(event.target.value)}
                  >
                    <option value="">{t("residentCeo.gateProviderDefault")}</option>
                    {decisionProviders.map((provider) => (
                      <option key={provider.providerId} value={provider.providerId}>
                        {provider.name} ({provider.providerId})
                      </option>
                    ))}
                  </select>
                </label>

                <label className="flex flex-col gap-1 ui-meta text-text-muted">
                  {t("residentCeo.gateMinConfidence")}
                  <TextInput
                    type="number"
                    label={t("residentCeo.gateMinConfidence")}
                    value={gateMinConfidence}
                    mono
                    onChange={setGateMinConfidence}
                    testId="resident-ceo-config-gate-confidence"
                  />
                </label>
              </>
            ) : null}
          </div>
        </div>

        <div className="mt-2 flex items-center justify-end gap-2 border-t border-border pt-3">
          <Button variant="ghost" onClick={onClose}>
            {t("residentCeo.closeConfig")}
          </Button>
          <Button
            variant="primary"
            loading={saving}
            disabled={!canSave}
            testId="resident-ceo-config-save"
            onClick={handleSubmit}
          >
            {t("residentCeo.saveConfiguration")}
          </Button>
        </div>
      </div>
    </Drawer>
  );
}
