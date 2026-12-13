// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { validateEntityJsonSchema, type EntityDocumentJsonSchema } from "../../src/domain/entity-json-schema.ts";

const uniqueObjectsSchema: EntityDocumentJsonSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "UniqueObjects/v1",
  type: "object",
  properties: {
    values: {
      type: "array",
      items: {
        type: "object",
        properties: { alpha: { type: "number" }, beta: { type: "number" } },
        required: ["alpha", "beta"],
        additionalProperties: false,
      },
      uniqueItems: true,
    },
  },
  required: ["values"],
  additionalProperties: false,
};

test("uniqueItems compares object values independently of property insertion order", () => {
  assert.match(
    validateEntityJsonSchema(uniqueObjectsSchema, {
      values: [
        { alpha: 1, beta: 2 },
        { beta: 2, alpha: 1 },
      ],
    }).join("\n"),
    /entries must be unique/u,
  );
});
