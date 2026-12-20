/** Hostnames that point into the server's own network: never fetched on a user's behalf. */
export const PRIVATE_HOST =
  /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.|\[?::1\]?$|\[?f[cd]|\[?fe80)/i;

/** A public http(s) URL, or null. */
export function publicHttpUrl(value: string): URL | null {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (!/^https?:$/.test(url.protocol) || !url.hostname.includes(".") || PRIVATE_HOST.test(url.hostname))
    return null;
  if (url.username || url.password) return null;
  return url;
}
