/**
 * HTML for the tooltip that is safe to show as it is.
 * It has a class of its own so that it can't be confused with text, which can be anything.
 */
export class Html {
  constructor(readonly code: string) {}
}

/**
 * Writes HTML with values in it, such as:
 *
 * ```
 * safeHtml`<strong>${name}</strong>`
 * ```
 *
 * Names and error messages can come from outside and must not add elements,
 * so every text is escaped.
 * Only `Html` is inserted as it is, also several in a row.
 */
export function safeHtml(parts: TemplateStringsArray, ...values: Array<string | number | Html | Html[]>): Html {
  // Not `String.raw(parts, …)`, which would write an escape such as `\u00A0` literally.
  return new Html(String.raw({ raw: parts }, ...values.map(toCode)));
}

/**
 * Turns a message into HTML, with what stands between backticks as code.
 * Markdown would do this by itself, but not inside an HTML table.
 */
export function messageHtml(message: string): Html {
  return new Html(escapeHtml(message).replace(/`([^`]*)`/g, "<code>$1</code>"));
}

function toCode(value: string | number | Html | Html[]): string {
  if (Array.isArray(value)) {
    return value.map(toCode).join("");
  }

  return value instanceof Html ? value.code : escapeHtml(String(value));
}

/**
 * Takes away the special meaning of HTML characters.
 * Line breaks become spaces, because an empty line would end the table.
 */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/"/g, "&quot;")
    .replace(/[\r\n]+/g, " ");
}
