export const BLOCKED_HTML_TAGS = new Set([
  "script",
  "iframe",
  "object",
  "embed",
  "base",
  "meta",
]);

export const URL_ATTRIBUTES = new Set([
  "href",
  "src",
  "action",
  "formaction",
]);

/**
 * Blocks dangerous URL schemes (`javascript:`, `vbscript:`, `data:text/html`)
 * in rendered HTML attributes as a defense-in-depth layer against DOM XSS.
 */
export function isUnsafeUrlAttribute(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const normalized = value.replace(/[\u0000-\u001f\s]+/g, "").toLowerCase();
  return (
    normalized.startsWith("javascript:") ||
    normalized.startsWith("vbscript:") ||
    normalized.startsWith("data:text/html")
  );
}
