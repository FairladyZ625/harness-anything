/**
 * Fast deterministic 32-bit-integer fingerprints for non-adversarial internal identifiers.
 *
 * Do not use this for authentication, signatures, content addressing, protocol
 * digests, or any value whose collision resistance is a security property.
 * The implementation uses FNV-1a-style lane mixing followed by Murmur3 fmix32.
 * It allocates no per-call byte buffers or scratch arrays and uses no crypto or BigInt.
 */

const BYTE_HEX = Array.from({ length: 256 }, (_, value) => value.toString(16).padStart(2, "0"));

function fmix32(value: number): number {
  let hash = value | 0;
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35);
  return (hash ^ (hash >>> 16)) | 0;
}

function u32ToHex(value: number): string {
  return (
    BYTE_HEX[(value >>> 24) & 0xff]! +
    BYTE_HEX[(value >>> 16) & 0xff]! +
    BYTE_HEX[(value >>> 8) & 0xff]! +
    BYTE_HEX[value & 0xff]!
  );
}

/**
 * Returns a deterministic lowercase hex fingerprint of `input` with 1–64
 * characters. It uses scalar numeric state and creates no per-call byte buffers
 * or scratch arrays.
 */
export function nonCryptoHex(input: string, length = 32): string {
  if (!Number.isInteger(length) || length < 1 || length > 64) {
    throw new RangeError(`nonCryptoHex length must be an integer from 1 to 64, received ${String(length)}`);
  }

  let h1 = 0x811c9dc5 | 0;
  let h2 = 0x9e3779b9 | 0;
  let h3 = 0x85ebca6b | 0;
  let h4 = 0xc2b2ae35 | 0;
  for (let index = 0; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ (code + index), 0x85ebca6b);
    h3 = Math.imul((h3 + code) | 0, 0xc2b2ae35);
    h4 = Math.imul(h4 ^ (code ^ index), 0x27d4eb2d);
  }

  let result = u32ToHex(fmix32(h1 ^ input.length));
  result += u32ToHex(fmix32(h2 ^ h1));
  result += u32ToHex(fmix32(h3 ^ h2));
  result += u32ToHex(fmix32(h4 ^ h3));
  result += u32ToHex(fmix32(h1 ^ h4 ^ 0x27d4eb2d));
  result += u32ToHex(fmix32(h2 ^ h1 ^ 0x165667b1));
  result += u32ToHex(fmix32(h3 ^ h2 ^ 0xd3a2646c));
  result += u32ToHex(fmix32(h4 ^ h3 ^ 0xfd7046c5));
  return result.slice(0, length);
}
