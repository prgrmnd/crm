import { isIP } from "node:net";

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Extracts the client IP from reverse-proxy headers without trusting the
 * client-spoofable leftmost entry of `x-forwarded-for`.
 */
export function getTrustedClientIp(headers: Headers): string | null {
  const realIp = headers.get("x-real-ip")?.trim();
  if (realIp && isIP(realIp)) return realIp;

  const forwardedIps = headers
    .get("x-forwarded-for")
    ?.split(",")
    .map((value) => value.trim())
    .filter(Boolean);

  if (forwardedIps && forwardedIps.length > 0) {
    for (let i = forwardedIps.length - 1; i >= 0; i--) {
      if (isIP(forwardedIps[i])) return forwardedIps[i];
    }
  }

  return null;
}

function resolveExpectedHost(request: { headers: Headers; url: string }): string | null {
  const host = request.headers.get("host")?.trim().toLowerCase();
  if (host) return host;

  try {
    return new URL(request.url).host.toLowerCase();
  } catch {
    return null;
  }
}

function isSameOriginUrl(rawUrl: string, expectedHost: string | null): boolean {
  if (!expectedHost) return false;

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }

  return parsed.host.toLowerCase() === expectedHost;
}

/**
 * Defense-in-depth CSRF check for state-changing browser requests.
 * Rejects explicit `Sec-Fetch-Site: cross-site`, cross-origin/invalid `Origin`
 * (including `"null"`), and cross-origin/invalid `Referer` when `Origin` is
 * absent, while allowing server-to-server calls that omit all three headers.
 */
export function isCrossSiteMutation(request: {
  method: string;
  headers: Headers;
  url: string;
}): boolean {
  const method = String(request.method || "GET").toUpperCase();
  if (!MUTATING_METHODS.has(method)) return false;

  const secFetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (secFetchSite === "cross-site") {
    return true;
  }

  const rawOrigin = request.headers.get("origin");
  if (rawOrigin !== null) {
    const origin = rawOrigin.trim();
    if (!origin || origin.toLowerCase() === "null") return true;
    return !isSameOriginUrl(origin, resolveExpectedHost(request));
  }

  const rawReferer = request.headers.get("referer");
  if (rawReferer !== null) {
    const referer = rawReferer.trim();
    if (!referer) return true;
    return !isSameOriginUrl(referer, resolveExpectedHost(request));
  }

  return false;
}
