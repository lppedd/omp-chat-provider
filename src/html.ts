/**
 * Takes away the special meaning of HTML characters. Account and limit names come from
 * outside and must not add elements. Line breaks become spaces, because an empty line
 * would end the table.
 */
export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/\s+/g, " ");
}
