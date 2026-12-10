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

  const forwardedHost = request.headers
    .get("x-forwarded-host")
    ?.split(",")[0]
    ?.trim()
    .toLowerCase();
  if (forwardedHost) return forwardedHost;

  try {
    return new URL(request.url).host.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Defense-in-depth CSRF check for state-changing browser requests.
 * Rejects cross-origin `Origin` headers (including `"null"`) and explicit
 * `Sec-Fetch-Site: cross-site` headers on POST/PUT/PATCH/DELETE requests.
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

  const origin = request.headers.get("origin")?.trim();
  if (!origin) return false;
  if (origin.toLowerCase() === "null") return true;

  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    return true;
  }

  if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") {
    return true;
  }

  const expectedHost = resolveExpectedHost(request);
  if (!expectedHost) return true;

  return originUrl.host.toLowerCase() !== expectedHost;
}
