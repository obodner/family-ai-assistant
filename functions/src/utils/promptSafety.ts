/**
 * Serializes untrusted external data as JSON, escapes angle brackets so it
 * cannot break out of XML delimiters, and wraps it in
 * <external_untrusted_data>.
 *
 * @param {string} source Data source identifier.
 * @param {unknown} data Untrusted payload from external source.
 * @return {string} Escaped XML-delimited string.
 */
export function wrapUntrustedData(
  source:
    | "gmail"
    | "calendar"
    | "tasks"
    | "gdrive"
    | "web_search"
    | "attachment",
  data: unknown
): string {
  const json = JSON.stringify(data) ?? "null";
  const escaped = json.replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
  return (
    `<external_untrusted_data source="${source}">\n` +
    `${escaped}\n` +
    "</external_untrusted_data>"
  );
}

/**
 * Strips angle brackets (< and >) from interpolated prompt variables so
 * user-supplied text cannot break out of XML prompt sections.
 *
 * @param {string} value Raw interpolated value.
 * @return {string} Sanitized string without < or >.
 */
export function sanitizeXmlVar(value: string): string {
  return value.replace(/[<>]/g, "").trim();
}

/**
 * Strips all HTTP/HTTPS URLs, markdown images, and markdown links from
 * model-generated text to prevent exfiltration or phishing links.
 *
 * @param {string} text Raw model reply text.
 * @return {string} Sanitized reply text with zero URLs.
 */
export function stripAllUrls(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\((?:https?:\/\/|www\.)[^)]+\)/gi, "$1")
    .replace(/\[([^\]]+)\]\((?:https?:\/\/|www\.)[^)]+\)/gi, "$1")
    .replace(/https?:\/\/[^\s<>"')]+/gi, "[link removed]")
    .replace(/\bwww\.[^\s<>"')]+/gi, "[link removed]")
    .trim();
}

const TRUSTED_GOOGLE_HOSTS = new Set([
  "drive.google.com",
  "docs.google.com",
  "calendar.google.com",
  "tasks.google.com",
]);

/**
 * Checks whether a URL string uses HTTPS and targets a trusted Google host.
 * @param {string} rawUrl Candidate URL.
 * @return {boolean} True if safe allowlisted Google HTTPS URL.
 */
export function isTrustedGoogleUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === "https:" &&
      TRUSTED_GOOGLE_HOSTS.has(parsed.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

/**
 * Preserves HTTPS links to trusted Google Workspace domains (Drive, Docs,
 * Calendar, Tasks) for clickable chat rendering while stripping all other
 * external URLs to defend against prompt-injection phishing links.
 * @param {string} text Raw assistant reply text.
 * @return {string} Sanitized reply text.
 */
export function sanitizeUrlsKeepTrustedGoogle(text: string): string {
  const placeholders: string[] = [];
  const stash = (value: string): string => {
    const idx = placeholders.length;
    placeholders.push(value);
    return `%%GLINK_${idx}%%`;
  };

  let out = (text || "").replace(
    /\[([^\]]+)\]\((https:\/\/[^)\s]+)\)/gi,
    (_m, label: string, url: string) =>
      isTrustedGoogleUrl(url) ? stash(`[${label}](${url})`) : label
  );

  out = out.replace(/https:\/\/[^\s<>"')]+/gi, (url) =>
    isTrustedGoogleUrl(url) ? stash(url) : "[link removed]"
  );

  out = stripAllUrls(out);
  return out.replace(
    /%%GLINK_(\d+)%%/g,
    (_m, i: string) => placeholders[Number(i)] ?? ""
  );
}
