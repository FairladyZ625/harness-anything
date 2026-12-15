import type { Pool, PoolClient } from "pg";
import { migrationWritable } from "../migration/types.ts";
import { WriterEpochError, type WriterEpochLease } from "../writer-epoch-contract.ts";
import { dialectUpsertDoNothingSql, ensurePoolDialectCapabilities } from "./dialect.ts";
import { commitPostgresTransaction } from "./transaction.ts";

export type PgEpochOperation = "acquire" | "current" | "floor" | "retire" | "begin" | "end";
export interface PgEpochRequest {
  readonly operation: PgEpochOperation;
  readonly repoId: string;
  readonly holderId: string;
  readonly now: string;
  readonly floor?: number;
  readonly epoch?: number;
}

export function pgEpochTransactions(pool: Pool) {
  let held: PoolClient | null = null;
  return {
    async execute(request: PgEpochRequest): Promise<WriterEpochLease | number | null> {
      if (request.operation === "end") {
        if (!held) throw new WriterEpochError("writer_epoch_invalid", "No PG append fence is held");
        const client = held;
        held = null;
        let releaseError: Error | undefined;
        try {
          // The held transaction only validates and locks the epoch. Release the fence
          // without synchronously committing its row-lock WAL; business writes own COMMIT.
          await client.query("ROLLBACK");
        } catch (error) {
          releaseError = error instanceof Error ? error : new Error(String(error));
          throw error;
        } finally {
          client.release(releaseError);
        }
        return null;
      }
      if (held) throw new WriterEpochError("writer_epoch_invalid", "A PG append fence is already held");
      const client = await pool.connect();
      const snapshot = request.operation === "current" || request.operation === "floor";
      let retained = false,
        committing = false,
        releaseError: Error | undefined;
      try {
        if (!snapshot) {
          const capabilities = await ensurePoolDialectCapabilities(pool, client);
          await client.query("BEGIN");
          await client.query("SET LOCAL statement_timeout = 0");
          if (capabilities.supportsTransactionDurationGuc) await client.query("SET LOCAL transaction_timeout = 0");
          if (request.operation === "acquire" || (request.operation === "retire" && request.floor !== undefined))
            await client.query(
              `INSERT INTO ha_repo_writer_epochs(repo_id) VALUES($1) ${dialectUpsertDoNothingSql(capabilities)}`,
              [request.repoId],
            );
        }
        const row = (
          await client.query<{
            writer_epoch: string;
            writer_holder_id: string | null;
            writer_issued_at: string | null;
            continuity_floor_epoch?: string | null;
            continuity_epoch?: string | null;
            migration_control: Parameters<typeof migrationWritable>[0];
          }>(
            `SELECT writer_epoch,writer_holder_id,writer_issued_at,continuity_floor_epoch,continuity_epoch,migration_control FROM ha_repo_writer_epochs WHERE repo_id=$1${request.operation === "acquire" || request.operation === "retire" ? " FOR UPDATE" : request.operation === "begin" ? " FOR SHARE" : ""}`,
            [request.repoId],
          )
        ).rows[0];
        const rawContinuityFloor = row?.continuity_floor_epoch == null ? undefined : Number(row.continuity_floor_epoch),
          rawContinuityEpoch = row?.continuity_epoch == null ? undefined : Number(row.continuity_epoch);
        let epoch = Number(row?.writer_epoch ?? 0),
          holder = row?.writer_holder_id,
          issuedAt = row?.writer_issued_at,
          continuityFloorEpoch =
            rawContinuityEpoch === epoch &&
            rawContinuityFloor !== undefined &&
            rawContinuityFloor >= 1 &&
            rawContinuityFloor <= epoch
              ? rawContinuityFloor
              : undefined;
        if (request.operation === "acquire") {
          if (!migrationWritable(row?.migration_control ?? null))
            throw new WriterEpochError("writer_epoch_stale", "Repository is sealed for storage migration");
          const floor = (
            await client.query<{ floor: string | null }>(
              "SELECT MAX(writer_epoch) AS floor FROM ha_repo_heads WHERE repo_id=$1",
              [request.repoId],
            )
          ).rows[0]!.floor;
          const existingEpoch = epoch,
            headsFloor = Number(floor ?? 0),
            observedFloor = request.floor ?? 0,
            migrationEpoch =
              row?.migration_control &&
              typeof row.migration_control.epoch === "number" &&
              Number.isSafeInteger(row.migration_control.epoch) &&
              row.migration_control.epoch > 0
                ? row.migration_control.epoch
                : 0,
            sameCenterRestart =
              existingEpoch > 0 &&
              holder !== null &&
              holder !== undefined &&
              !holder.startsWith("migration:") &&
              observedFloor <= existingEpoch &&
              headsFloor <= existingEpoch;
          epoch = Math.max(existingEpoch, headsFloor, observedFloor) + 1;
          if (!Number.isSafeInteger(epoch))
            throw new WriterEpochError("writer_epoch_invalid", "PG writer epoch exceeds the safe integer range");
          const minMigrationFloor = migrationEpoch > 0 ? Math.min(epoch, migrationEpoch + 1) : 1;
          continuityFloorEpoch = sameCenterRestart
            ? Math.max(continuityFloorEpoch ?? existingEpoch, minMigrationFloor)
            : epoch;
          await client.query(
            "UPDATE ha_repo_writer_epochs SET writer_epoch=$2,writer_holder_id=$3,writer_issued_at=$4,continuity_floor_epoch=$5,continuity_epoch=$2 WHERE repo_id=$1",
            [request.repoId, epoch, request.holderId, request.now, continuityFloorEpoch],
          );
          holder = request.holderId;
          issuedAt = request.now;
        }
        if (request.operation === "begin") {
          if (
            !row ||
            epoch !== request.epoch ||
            holder !== request.holderId ||
            !migrationWritable(row.migration_control)
          )
            throw new WriterEpochError(
              "writer_epoch_stale",
              `writer epoch ${request.epoch} for ${request.repoId} is stale`,
            );
          await client.query("SET LOCAL idle_in_transaction_session_timeout = 0");
          held = client;
          retained = true;
          return null;
        }
        if (request.operation === "retire") {
          if (request.floor !== undefined) {
            const nextFloor = Math.max(epoch, request.floor);
            if (!Number.isSafeInteger(nextFloor))
              throw new WriterEpochError("writer_epoch_invalid", "PG writer epoch exceeds the safe integer range");
            await client.query(
              "UPDATE ha_repo_writer_epochs SET writer_epoch=$2,writer_holder_id=NULL,writer_issued_at=NULL,continuity_floor_epoch=NULL,continuity_epoch=NULL WHERE repo_id=$1",
              [request.repoId, nextFloor],
            );
            epoch = nextFloor;
          } else {
            await client.query(
              "UPDATE ha_repo_writer_epochs SET writer_holder_id=NULL,writer_issued_at=NULL,continuity_floor_epoch=NULL,continuity_epoch=NULL WHERE repo_id=$1 AND writer_holder_id=$2",
              [request.repoId, request.holderId],
            );
          }
          holder = null;
          issuedAt = null;
          continuityFloorEpoch = undefined;
        }
        // Snapshot checks neither produce lock WAL nor claim the enclosing write's COMMIT phase.
        if (!snapshot)
          await commitPostgresTransaction(client, () => {
            committing = true;
          });
        if (request.operation === "floor") return epoch;
        return holder && issuedAt
          ? {
              repoId: request.repoId,
              holderId: holder,
              epoch,
              version: epoch,
              issuedAt,
              ...(continuityFloorEpoch !== undefined ? { continuityFloorEpoch } : {}),
            }
          : null;
      } catch (error) {
        if (snapshot) throw error;
        if (committing) {
          releaseError = error instanceof Error ? error : new Error(String(error));
          throw error;
        }
        try {
          await client.query("ROLLBACK");
        } catch (rollback) {
          releaseError = new AggregateError([error, rollback], "PG writer epoch operation and rollback failed");
          throw releaseError;
        }
        throw error;
      } finally {
        if (!retained) client.release(releaseError);
      }
    },
    async close() {
      if (!held) return;
      const client = held;
      held = null;
      try {
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }
    },
  };
}
