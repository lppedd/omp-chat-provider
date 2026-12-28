import type { Notice, Severity } from "../notices.ts";
import { type Html, messageHtml, safeHtml } from "../html.ts";

/**
 * The icon and the color for each severity, the most serious first.
 * The colors are those of VS Code's Problems panel, so they fit every theme.
 */
const STYLES: Record<Severity, { readonly icon: string; readonly color: string }> = {
  error: {
    icon: "error",
    color: "problemsErrorIcon-foreground",
  },
  warning: {
    icon: "warning",
    color: "problemsWarningIcon-foreground",
  },
  information: {
    icon: "info",
    color: "problemsInfoIcon-foreground",
  },
};

/**
 * Sorts notices by severity. Those that are equally serious keep their order.
 */
export function sortNotices(notices: readonly Notice[]): Notice[] {
  const order = Object.keys(STYLES);
  return [...notices].sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity));
}

/**
 * Writes notices as an HTML table for a tooltip, one below the other. It is separate from
 * the table of quotas, whose columns would otherwise be pulled apart by long texts.
 *
 * The icons are written as HTML. VS Code could also replace texts such as `$(error)`, but
 * it would do so in the texts of a provider as well.
 */
export function noticeTable(notices: readonly Notice[]): Html {
  const rows = notices.flatMap((notice) => {
    const { severity, title, detail } = notice;
    const { icon, color } = STYLES[severity];
    return [
      safeHtml`<span class="codicon codicon-${icon}" style="color:var(--vscode-${color});"></span>&nbsp;<strong>${messageHtml(title)}</strong>`,
      ...(detail === undefined ? [] : [messageHtml(detail)]),
    ];
  });
  return safeHtml`<table>${rows.map((row) => safeHtml`<tr><td>${row}</td></tr>`)}</table>`;
}
