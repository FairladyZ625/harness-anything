import { execFileSync } from "node:child_process";
import { cloneGoldenGitRepo } from "../../../tools/fixtures/golden-ledger.ts";
import { openBootstrappedRepoCell as openRepoCell } from "./repo-settings.fixture.ts";

export const actor = {
  principal: { personId: "person-surface" },
  executor: null,
} as const;

export function evidence(
  receipt: Awaited<ReturnType<Awaited<ReturnType<typeof openRepoCell>>["run"]>>,
): Record<string, unknown> {
  return JSON.parse(String(receipt.evidence)) as Record<string, unknown>;
}

export function initRepo(rootDir: string): void {
  cloneGoldenGitRepo(rootDir, { variant: "basic" });
}
export function git(rootDir: string, ...args: readonly string[]): string {
  return execFileSync("git", ["-C", rootDir, ...args], {
    encoding: "utf8",
  }).trim();
}
