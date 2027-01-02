export function normalizeHttpMethod(method?: string): string {
  return (method || "GET").toUpperCase();
}

export const getHeaders = (headers?: HeadersInit): Record<string, string> =>
  headers ? Object.fromEntries(new Headers(headers)) : {};
