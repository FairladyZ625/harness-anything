// harness-test-tier: contract
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DEFAULT_MAX_QUARANTINE_DAYS, readTestQuarantine, validateTestQuarantine } from "./test-quarantine.mjs";

const FIXED_NOW = new Date("2026-09-01T00:00:00.000Z");

test("test quarantine accepts an empty tests list", () => {
  assert.deepEqual(validateTestQuarantine({ schema: "harness-test-quarantine/v1", tests: [] }, { now: FIXED_NOW }), []);
  const repoRoot = path.resolve(import.meta.dirname, "..");
  assert.deepEqual(readTestQuarantine(repoRoot), []);
});

test("test quarantine requires an owner task", () => {
  assert.match(
    validateTestQuarantine(
      {
        schema: "harness-test-quarantine/v1",
        tests: [{ test: "a", quarantinedAt: "2026-08-27" }],
      },
      { now: FIXED_NOW },
    ).join("\n"),
    /ownerTask/u,
  );
});

test("test quarantine accepts a dated owner-backed entry within the 14-day TTL", () => {
  assert.equal(DEFAULT_MAX_QUARANTINE_DAYS, 14);
  assert.deepEqual(
    validateTestQuarantine(
      {
        schema: "harness-test-quarantine/v1",
        tests: [{ test: "a", ownerTask: "task_f9443002d6d995489ebf082911", quarantinedAt: "2026-08-27" }],
      },
      { now: "2026-09-10T23:59:59.999Z" },
    ),
    [],
  );
});

test("test quarantine rejects entries whose quarantinedAt exceeds the 14-day TTL", () => {
  const errors = validateTestQuarantine(
    {
      schema: "harness-test-quarantine/v1",
      tests: [{ test: "a", ownerTask: "task_f9443002d6d995489ebf082911", quarantinedAt: "2026-08-27" }],
    },
    { now: "2026-09-11T00:00:00.000Z" },
  );
  assert.match(errors.join("\n"), /expired after 14-day TTL/u);

  // Default wall-clock now also rejects historically expired entries without injecting now.
  assert.match(
    validateTestQuarantine({
      schema: "harness-test-quarantine/v1",
      tests: [{ test: "a", ownerTask: "task_f9443002d6d995489ebf082911", quarantinedAt: "2026-08-27" }],
    }).join("\n"),
    /expired after 14-day TTL/u,
  );
});

test("test quarantine validates optional expiresOn bounds and expiration", () => {
  const validWithinTtl = {
    schema: "harness-test-quarantine/v1",
    tests: [
      {
        test: "a",
        ownerTask: "task_f9443002d6d995489ebf082911",
        quarantinedAt: "2026-08-27",
        expiresOn: "2026-09-03",
      },
    ],
  };
  assert.deepEqual(validateTestQuarantine(validWithinTtl, { now: "2026-09-03T23:59:59.999Z" }), []);
  assert.match(
    validateTestQuarantine(validWithinTtl, { now: "2026-09-04T00:00:00.000Z" }).join("\n"),
    /expired on 2026-09-03/u,
  );

  assert.deepEqual(
    validateTestQuarantine(
      {
        schema: "harness-test-quarantine/v1",
        tests: [
          {
            test: "a",
            ownerTask: "task_f9443002d6d995489ebf082911",
            quarantinedAt: "2026-08-27",
            expiresOn: "2026-09-10",
          },
        ],
      },
      { now: "2026-09-10T12:00:00.000Z" },
    ),
    [],
  );

  assert.match(
    validateTestQuarantine(
      {
        schema: "harness-test-quarantine/v1",
        tests: [
          {
            test: "a",
            ownerTask: "task_f9443002d6d995489ebf082911",
            quarantinedAt: "2026-08-27",
            expiresOn: "2026-09-11",
          },
        ],
      },
      { now: "2026-08-27T00:00:00.000Z" },
    ).join("\n"),
    /exceeds max 14-day TTL/u,
  );

  assert.match(
    validateTestQuarantine(
      {
        schema: "harness-test-quarantine/v1",
        tests: [
          {
            test: "a",
            ownerTask: "task_f9443002d6d995489ebf082911",
            quarantinedAt: "2026-08-27",
            expiresOn: "2026-08-26",
          },
        ],
      },
      { now: "2026-08-27T00:00:00.000Z" },
    ).join("\n"),
    /cannot precede quarantinedAt/u,
  );
});

test("test quarantine rejects invalid quarantinedAt and expiresOn calendar dates", () => {
  for (const quarantinedAt of ["2026-8-27", "2026-02-30", "2026-13-01", "not-a-date", ""]) {
    assert.match(
      validateTestQuarantine(
        {
          schema: "harness-test-quarantine/v1",
          tests: [{ test: "a", ownerTask: "task_f9443002d6d995489ebf082911", quarantinedAt }],
        },
        { now: FIXED_NOW },
      ).join("\n"),
      /requires quarantinedAt YYYY-MM-DD/u,
      String(quarantinedAt),
    );
  }

  for (const expiresOn of ["2026-9-3", "2026-04-31", "not-a-date", ""]) {
    assert.match(
      validateTestQuarantine(
        {
          schema: "harness-test-quarantine/v1",
          tests: [
            {
              test: "a",
              ownerTask: "task_f9443002d6d995489ebf082911",
              quarantinedAt: "2026-08-27",
              expiresOn,
            },
          ],
        },
        { now: FIXED_NOW },
      ).join("\n"),
      /requires expiresOn YYYY-MM-DD/u,
      String(expiresOn),
    );
  }
});

test("readTestQuarantine throws on expired entries when reading from repoRoot", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ha-quarantine-ttl-"));
  try {
    mkdirSync(path.join(dir, "tools"), { recursive: true });
    writeFileSync(
      path.join(dir, "tools", "test-quarantine.json"),
      JSON.stringify({
        schema: "harness-test-quarantine/v1",
        tests: [{ test: "a", ownerTask: "task_f9443002d6d995489ebf082911", quarantinedAt: "2026-08-27" }],
      }),
      "utf8",
    );
    assert.throws(() => readTestQuarantine(dir, { now: "2026-09-11T00:00:00.000Z" }), /expired after 14-day TTL/u);
    assert.equal(readTestQuarantine(dir, { now: "2026-09-10T00:00:00.000Z" }).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("test quarantine ownerTask must be one of the two real task id shapes", () => {
  for (const ownerTask of ["task_f9443002d6d995489ebf082911", "task_01KWVTPX3AH5TG8VK4RJYXE7EZ"]) {
    assert.deepEqual(
      validateTestQuarantine(
        {
          schema: "harness-test-quarantine/v1",
          tests: [{ test: "a", ownerTask, quarantinedAt: "2026-08-27" }],
        },
        { now: FIXED_NOW },
      ),
      [],
      ownerTask,
    );
  }

  for (const ownerTask of [
    "task_abc123",
    "task_2301",
    "task_f7cc215a54a194898ad733c20",
    "task_01kwvtpx3ah5tg8vk4rjyxe7ez",
  ]) {
    assert.match(
      validateTestQuarantine(
        {
          schema: "harness-test-quarantine/v1",
          tests: [{ test: "a", ownerTask, quarantinedAt: "2026-08-27" }],
        },
        { now: FIXED_NOW },
      ).join("\n"),
      /ownerTask/u,
      ownerTask,
    );
  }
});
