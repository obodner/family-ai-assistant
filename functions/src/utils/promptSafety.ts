/**
 * Serializes untrusted external data as JSON, escapes angle brackets so it
 * cannot break out of XML delimiters, and wraps it in
 * <external_untrusted_data>.
 *
 * @param {"gmail" | "calendar" | "tasks" | "web_search" | "attachment"} source
 *   Data source.
 * @param {unknown} data Untrusted payload from external source.
 * @return {string} Escaped XML-delimited string.
 */
export function wrapUntrustedData(
  source: "gmail" | "calendar" | "tasks" | "web_search" | "attachment",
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
