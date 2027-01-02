/**
 * Small, deterministic hash for cache keys. (Not crypto.)
 * @param str The string to hash
 * @returns A base36 string representation of the hash
 */
export function fnv1a32ToKeyPart(str: string): string {
  let hash = 0x811c9dc5; // 2166136261
  let i = 0;
  while (i < str.length) {
    const codePoint = str.codePointAt(i) ?? 0;
    hash ^= codePoint;
    hash = Math.imul(hash, 0x01000193); // 16777619
    i += codePoint > 0xffff ? 2 : 1;
  }
  // Unsigned 32-bit to a compact base36 string.
  return (hash >>> 0).toString(36);
}

export function toFlatObj<T extends Record<string, unknown>>(
  data: Record<string, unknown>,
): T {
  const out: Record<string, unknown> = {};
  const stack: Array<[string, unknown]> = Object.entries(data);

  while (stack.length) {
    const entry = stack.pop();
    if (!entry) continue;
    const [key, val] = entry;
    if (val === undefined) continue;

    const isFlattenable =
      val !== null && typeof val === "object" && !Array.isArray(val);
    if (!isFlattenable) {
      out[key] = val;
      continue;
    }

    for (const [k, v] of Object.entries(val)) {
      stack.push([`${key}.${k}`, v]);
    }
  }

  return out as T;
}

export function base64UrlEncode(bytes: Uint8Array): string {
  return btoa(String.fromCodePoint(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

export const pseudoId = (): string =>
  `${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
