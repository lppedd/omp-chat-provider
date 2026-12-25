/**
 * Turns a message into HTML, with what stands between backticks as code. Markdown would do
 * this by itself, but not inside an HTML table.
 */
export function htmlText(message: string): string {
  return escapeHtml(message).replace(/`([^`]*)`/g, "<code>$1</code>");
}

/**
 * Takes away the special meaning of HTML characters. Names and error messages can come from
 * outside and must not add elements. Line breaks become spaces, because an empty line
 * would end the table.
 */
export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/\s+/g, " ");
}
