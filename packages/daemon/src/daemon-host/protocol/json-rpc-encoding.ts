// JSON-RPC line framing shared by the protocol server and the transport. The server may encode a
// response once, then hand the same bytes to the transport; this keeps reply-size accounting exact
// without serializing every result twice on the hot path.
const preEncodedFrame = Symbol("harness.jsonRpcPreEncodedFrame");
// WeakMap rather than an own symbol property so frozen result objects (e.g. EntityKindCatalogV1)
// can carry pre-serialized JSON without mutation and are reclaimed automatically on cache eviction.
const preSerializedResultJson = new WeakMap<object, string>();

export function encodeJsonRpcFrame(frame: unknown): string {
  const direct = preEncodedOf(frame);
  if (direct !== null) return direct;
  if (Array.isArray(frame)) {
    const encoded = frame.map((item) => preEncodedOf(item));
    if (encoded.every((item): item is string => item !== null))
      return `[${encoded.map((item) => item.trimEnd()).join(",")}]\n`;
  }
  const fastSuccess = encodeSuccessWithPreSerializedResult(frame);
  if (fastSuccess !== null) return fastSuccess;
  return `${JSON.stringify(frame)}\n`;
}

export function attachEncodedJsonRpcFrame<T extends object>(frame: T, encoded: string): T {
  Object.defineProperty(frame, preEncodedFrame, { value: encoded, enumerable: false, configurable: false });
  return frame;
}

/** Associates pre-serialized JSON text with a validated read result object for zero-stringify reply framing. */
export function attachPreSerializedResultJson<T extends object>(result: T, serializedJson: string): T {
  preSerializedResultJson.set(result, serializedJson);
  return result;
}

export function preSerializedResultJsonOf(result: unknown): string | null {
  if (typeof result !== "object" || result === null) return null;
  return preSerializedResultJson.get(result) ?? null;
}

/** Exact encoded byte length of a frame, counting UTF-8 bytes and the trailing newline. */
export function encodedFrameBytes(encoded: string): number {
  return Buffer.byteLength(encoded);
}

function preEncodedOf(frame: unknown): string | null {
  if (typeof frame !== "object" || frame === null) return null;
  const encoded = (frame as { readonly [preEncodedFrame]?: unknown })[preEncodedFrame];
  return typeof encoded === "string" ? encoded : null;
}

function encodeSuccessWithPreSerializedResult(frame: unknown): string | null {
  if (typeof frame !== "object" || frame === null || Array.isArray(frame)) return null;
  const record = frame as Record<string, unknown>;
  if (record.jsonrpc !== "2.0" || !Object.hasOwn(record, "id") || !Object.hasOwn(record, "result")) return null;
  if (Object.hasOwn(record, "error") || Object.keys(record).length !== 3) return null;
  const id = record.id;
  if (id !== null && typeof id !== "string" && (typeof id !== "number" || !Number.isFinite(id))) return null;
  const serializedResult = preSerializedResultJsonOf(record.result);
  if (serializedResult === null) return null;
  return `{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":${serializedResult}}\n`;
}
