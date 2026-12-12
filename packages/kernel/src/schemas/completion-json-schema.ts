import { compiledPattern } from "../domain/compiled-pattern.ts";
import { stableStringify } from "../integrity/stable-hash.ts";

const VALID_TYPES = new Set(["null", "boolean", "object", "array", "number", "integer", "string"]);
const ALLOWED_KEYWORDS = new Set([
  "$schema",
  "$id",
  "$comment",
  "title",
  "description",
  "default",
  "examples",
  "type",
  "const",
  "enum",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "pattern",
  "items",
  "minItems",
  "maxItems",
  "uniqueItems",
  "properties",
  "required",
  "additionalProperties",
  "minProperties",
  "maxProperties",
  "anyOf",
  "oneOf",
  "allOf",
  "not",
]);

function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Validate that a completion predicate `resultSchema` is a synchronous, self-contained Draft-07 schema. */
export function completionResultSchemaError(schema: unknown, path = "$"): string | undefined {
  if (!isPlainObject(schema)) return `${path}: schema must be a JSON object`;
  if (schema.$async === true) return "Completion predicate schemas must be synchronous draft-07 schemas";
  if ("$ref" in schema) return `${path}: external or $ref schema references are not permitted`;
  for (const key of Object.keys(schema)) {
    if (!ALLOWED_KEYWORDS.has(key)) return `${path}: unknown schema keyword "${key}"`;
  }
  if ("type" in schema) {
    const type = schema.type;
    if (typeof type === "string") {
      if (!VALID_TYPES.has(type)) return `${path}.type: invalid JSON Schema type "${type}"`;
    } else if (Array.isArray(type) && type.length > 0 && type.every((entry) => typeof entry === "string")) {
      for (const entry of type) {
        if (!VALID_TYPES.has(entry)) return `${path}.type: invalid JSON Schema type "${entry}"`;
      }
    } else {
      return `${path}.type: must be a valid JSON Schema type string or non-empty array of types`;
    }
  }
  if ("enum" in schema && (!Array.isArray(schema.enum) || schema.enum.length === 0)) {
    return `${path}.enum: must be a non-empty array`;
  }
  for (const numeric of [
    "minimum",
    "maximum",
    "exclusiveMinimum",
    "exclusiveMaximum",
    "minLength",
    "maxLength",
    "minItems",
    "maxItems",
    "minProperties",
    "maxProperties",
  ] as const) {
    if (numeric in schema && (typeof schema[numeric] !== "number" || !Number.isFinite(schema[numeric]))) {
      return `${path}.${numeric}: must be a finite number`;
    }
  }
  if (
    "multipleOf" in schema &&
    (typeof schema.multipleOf !== "number" || !Number.isFinite(schema.multipleOf) || schema.multipleOf <= 0)
  ) {
    return `${path}.multipleOf: must be a strictly positive finite number`;
  }
  if ("pattern" in schema) {
    if (typeof schema.pattern !== "string") return `${path}.pattern: must be a string`;
    try {
      compiledPattern(schema.pattern);
    } catch (error) {
      return `${path}.pattern: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  if ("uniqueItems" in schema && typeof schema.uniqueItems !== "boolean") {
    return `${path}.uniqueItems: must be a boolean`;
  }
  if ("required" in schema) {
    if (!Array.isArray(schema.required) || !schema.required.every((entry) => typeof entry === "string")) {
      return `${path}.required: must be an array of strings`;
    }
  }
  if ("properties" in schema) {
    if (!isPlainObject(schema.properties)) return `${path}.properties: must be an object`;
    for (const [prop, propSchema] of Object.entries(schema.properties)) {
      const error = completionResultSchemaError(propSchema, `${path}.properties.${prop}`);
      if (error) return error;
    }
  }
  if ("additionalProperties" in schema && typeof schema.additionalProperties !== "boolean") {
    const error = completionResultSchemaError(schema.additionalProperties, `${path}.additionalProperties`);
    if (error) return error;
  }
  if ("items" in schema) {
    if (Array.isArray(schema.items)) {
      for (let i = 0; i < schema.items.length; i += 1) {
        const error = completionResultSchemaError(schema.items[i], `${path}.items[${i}]`);
        if (error) return error;
      }
    } else {
      const error = completionResultSchemaError(schema.items, `${path}.items`);
      if (error) return error;
    }
  }
  for (const composite of ["anyOf", "oneOf", "allOf"] as const) {
    if (composite in schema) {
      const list = schema[composite];
      if (!Array.isArray(list) || list.length === 0) return `${path}.${composite}: must be a non-empty array`;
      for (let i = 0; i < list.length; i += 1) {
        const error = completionResultSchemaError(list[i], `${path}.${composite}[${i}]`);
        if (error) return error;
      }
    }
  }
  if ("not" in schema) {
    const error = completionResultSchemaError(schema.not, `${path}.not`);
    if (error) return error;
  }
  return undefined;
}

function matchesType(type: string, value: unknown): boolean {
  switch (type) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return isPlainObject(value);
    default:
      return false;
  }
}

/** Validate a completion witness predicate against a frozen Draft-07 `resultSchema`. */
export function validateCompletionPredicateValue(
  schema: Readonly<Record<string, unknown>>,
  value: unknown,
  prefix: string,
): readonly string[] {
  const schemaError = completionResultSchemaError(schema);
  if (schemaError) return [`${prefix}: ${schemaError}`];
  const issues: string[] = [];
  validateNode(schema, value, prefix, issues);
  return issues;
}

function validateNode(schema: Readonly<Record<string, unknown>>, value: unknown, path: string, issues: string[]): void {
  if ("type" in schema) {
    const types = Array.isArray(schema.type) ? (schema.type as readonly string[]) : [schema.type as string];
    if (!types.some((type) => matchesType(type, value))) {
      issues.push(`${path}: should be ${types.join(",")}`);
      return;
    }
  }
  if ("const" in schema && stableStringify(value) !== stableStringify(schema.const)) {
    issues.push(`${path}: should be equal to constant`);
  }
  if ("enum" in schema) {
    const allowed = schema.enum as readonly unknown[];
    const encoded = stableStringify(value);
    if (!allowed.some((entry) => stableStringify(entry) === encoded)) {
      issues.push(`${path}: should be equal to one of the allowed values`);
    }
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      issues.push(`${path}: should be >= ${schema.minimum}`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      issues.push(`${path}: should be <= ${schema.maximum}`);
    }
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) {
      issues.push(`${path}: should be > ${schema.exclusiveMinimum}`);
    }
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) {
      issues.push(`${path}: should be < ${schema.exclusiveMaximum}`);
    }
    if (typeof schema.multipleOf === "number" && schema.multipleOf > 0) {
      const quotient = value / schema.multipleOf;
      if (Math.abs(quotient - Math.round(quotient)) > 1e-9) {
        issues.push(`${path}: should be multiple of ${schema.multipleOf}`);
      }
    }
  }
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      issues.push(`${path}: should NOT be shorter than ${schema.minLength} characters`);
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      issues.push(`${path}: should NOT be longer than ${schema.maxLength} characters`);
    }
    if (typeof schema.pattern === "string" && !compiledPattern(schema.pattern).test(value)) {
      issues.push(`${path}: should match pattern "${schema.pattern}"`);
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      issues.push(`${path}: should NOT have fewer than ${schema.minItems} items`);
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      issues.push(`${path}: should NOT have more than ${schema.maxItems} items`);
    }
    if (schema.uniqueItems === true && new Set(value.map(stableStringify)).size !== value.length) {
      issues.push(`${path}: should NOT have duplicate items`);
    }
    if ("items" in schema) {
      if (Array.isArray(schema.items)) {
        for (let i = 0; i < Math.min(value.length, schema.items.length); i += 1) {
          validateNode(schema.items[i] as Readonly<Record<string, unknown>>, value[i], `${path}.${i}`, issues);
        }
      } else if (isPlainObject(schema.items)) {
        for (let i = 0; i < value.length; i += 1) {
          validateNode(schema.items, value[i], `${path}.${i}`, issues);
        }
      }
    }
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (typeof schema.minProperties === "number" && keys.length < schema.minProperties) {
      issues.push(`${path}: should NOT have fewer than ${schema.minProperties} properties`);
    }
    if (typeof schema.maxProperties === "number" && keys.length > schema.maxProperties) {
      issues.push(`${path}: should NOT have more than ${schema.maxProperties} properties`);
    }
    if (Array.isArray(schema.required)) {
      for (const req of schema.required as readonly string[]) {
        if (!Object.hasOwn(value, req) || value[req] === undefined) {
          issues.push(`${path}.${req}: should have required property '${req}'`);
        }
      }
    }
    const properties = isPlainObject(schema.properties) ? schema.properties : undefined;
    if (properties) {
      for (const [prop, propSchema] of Object.entries(properties)) {
        if (Object.hasOwn(value, prop) && value[prop] !== undefined && isPlainObject(propSchema)) {
          validateNode(propSchema, value[prop], `${path}.${prop}`, issues);
        }
      }
    }
    if ("additionalProperties" in schema) {
      for (const key of keys) {
        if (properties && Object.hasOwn(properties, key)) continue;
        if (schema.additionalProperties === false) {
          issues.push(`${path}.${key}: should NOT have additional properties`);
        } else if (isPlainObject(schema.additionalProperties)) {
          validateNode(schema.additionalProperties, value[key], `${path}.${key}`, issues);
        }
      }
    }
  }
  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      validateNode(sub as Readonly<Record<string, unknown>>, value, path, issues);
    }
  }
  if (Array.isArray(schema.anyOf)) {
    const matched = schema.anyOf.some((sub) => {
      const subIssues: string[] = [];
      validateNode(sub as Readonly<Record<string, unknown>>, value, path, subIssues);
      return subIssues.length === 0;
    });
    if (!matched) issues.push(`${path}: should match some schema in anyOf`);
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((sub) => {
      const subIssues: string[] = [];
      validateNode(sub as Readonly<Record<string, unknown>>, value, path, subIssues);
      return subIssues.length === 0;
    }).length;
    if (matches !== 1) issues.push(`${path}: should match exactly one schema in oneOf`);
  }
  if (isPlainObject(schema.not)) {
    const subIssues: string[] = [];
    validateNode(schema.not, value, path, subIssues);
    if (subIssues.length === 0) issues.push(`${path}: should NOT be valid`);
  }
}
