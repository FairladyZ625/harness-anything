import { AUTHORITY_CLIENT_ID_FIELD } from "../authorization-provider.ts";
import { randomUUID } from "node:crypto";
import { coded } from "../agent-runtime-contract.ts";
import type { IdentitySessionPort } from "@harness-anything/kernel";
import { createEdgeJoinStore, type EdgeJoinRecord } from "./edge-join.ts";

export function restoreEdgeJoinStore(
  journal: {
    read(): readonly string[];
    append(line: string): unknown;
  },
  now?: () => string,
): ReturnType<typeof createEdgeJoinStore> {
  const records = journal
    .read()
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter(
      (record): record is Record<string, unknown> & { readonly record: EdgeJoinRecord } =>
        record.schema === "harness-edge-join/v2" &&
        record.kind === "record" &&
        typeof record.record === "object" &&
        record.record !== null,
    )
    .map((record) => record.record);
  return createEdgeJoinStore({
    records,
    ...(now ? { now } : {}),
    onChange: (record) => journal.append(JSON.stringify({ schema: "harness-edge-join/v2", kind: "record", record })),
  });
}

export interface EdgeJoinRecovery {
  readonly nodeId: string;
  readonly credential?: string;
}

export async function admitEdgeJoin(input: {
  readonly joinId: string;
  readonly inviteToken?: string;
  readonly accessToken: string;
  readonly oidc: IdentitySessionPort;
  readonly edgeJoins: ReturnType<typeof createEdgeJoinStore>;
  readonly validateSnapshot: (record: EdgeJoinRecord) => Promise<void>;
  readonly registerNode: (record: EdgeJoinRecord, nodeId: string) => Promise<string>;
}): Promise<{
  readonly joinId: string;
  readonly nodeId: string;
  readonly personId: string;
  readonly credential: string;
  readonly repoIds: readonly string[];
}> {
  const initial = input.edgeJoins.assertConsumable(input.joinId, input.inviteToken),
    nodeId = randomUUID();
  await authenticateEdgeJoin(initial, input.oidc, input.accessToken, nodeId);
  return input.oidc.serialize(async () => {
    // Revocation and competing consumption share the OIDC writer with this final check and transition.
    const record = input.edgeJoins.assertConsumable(input.joinId, input.inviteToken);
    if (record.personId !== initial.personId)
      throw coded("edge_join_invalid", "The edge join invitation changed during admission.");
    await input.validateSnapshot(record);
    // The last look before minting: an invitation crossing its TTL during snapshot validation must leave no node.
    input.edgeJoins.assertConsumable(input.joinId, input.inviteToken);
    const credential = await input.registerNode(record, nodeId);
    input.edgeJoins.consume(input.joinId, nodeId);
    return { joinId: record.joinId, nodeId, personId: record.personId, credential, repoIds: record.repoIds };
  });
}

/** Verify the link's person without allowing a browser login to transfer an existing device. */
export async function authenticateEdgeJoin(
  record: EdgeJoinRecord,
  oidc: IdentitySessionPort,
  accessToken: string,
  nodeId = randomUUID(),
): Promise<void> {
  const auth = await oidc.bind({
    transportKind: "fleet-tls",
    humanAccessToken: accessToken,
    fleetExpectedAzps: [{ [AUTHORITY_CLIENT_ID_FIELD]: record.loginClientId, personId: record.personId }],
    nodePrincipal: { nodeId, personId: record.personId },
  });
  if (auth.oidcPrincipal?.personId !== record.personId)
    throw coded("person_mismatch", "The signed-in person does not match the invitation.");
}
