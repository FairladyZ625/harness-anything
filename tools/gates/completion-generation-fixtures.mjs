import { readFileSync } from "node:fs";
import { sha256Text } from "../../packages/kernel/src/integrity/stable-hash.ts";
import { validateCurrentCanonicalEvent } from "../../packages/kernel/src/domain/doc-sync-canonical-events.ts";

export const completionGenerationFixtures = new Map(
  Object.entries(JSON.parse(readFileSync(new URL("./completion-generation-fixtures.json", import.meta.url))).samples),
);

/**
 * dec_5EC2631352B17EE2BF4979E37E + dec_7AA16C3758FA4E0C4C177CEBBA/CH1:
 * retain the sampled Gen1/Gen2 completion source bytes verbatim and verify they cannot enter live
 * admission now that offline Gen1/Gen2 conversion is retired.
 */
export function verifyFrozenCompletionSample(body, file) {
  const retained = completionGenerationFixtures.get(file);
  if (!retained || sha256Text(body) !== retained.sha256) throw new Error("retained completion bytes changed");
  const sampled = JSON.parse(body);
  if (validateCurrentCanonicalEvent(sampled).length === 0)
    throw new Error("historical completion entered live admission");
  return sampled;
}
