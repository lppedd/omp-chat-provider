import type { AccountQuota } from "../gateway/protocol.ts";
import type { Quotas } from "./quotas.ts";
import { escapeHtml, htmlText } from "../html.ts";
import { moment, timeZone } from "../time.ts";
import { accountTitles, bar, limitTitle, NO_QUOTAS, resetText, savedResetsRows, usedText } from "./format.ts";

/**
 * Writes the quotas as an HTML table, which a tooltip in Markdown may contain.
 * All accounts share it, which keeps the columns aligned. Everything else is a row of it
 * too, because VS Code puts other text a few pixels further left than the cells.
 *
 * It isn't a Markdown table, because a cell can't span several columns there.
 * An account's name is usually longer than those of its limits. In the first column
 * alone, it would take the room of the others, as VS Code makes a tooltip at most 500
 * pixels wide.
 *
 * Returns `undefined` if there is nothing to show because the quotas can't be read.
 * The reason is a matter for the notices.
 */
export function quotaTable(quotas: Quotas): string | undefined {
  const { accounts, updatedAt, state } = quotas;
  const titles = accountTitles(accounts);
  const rows = accounts.flatMap((account, index) => accountRows(titles[index]!, account));

  if (accounts.length === 0 && state === "outdated") {
    return undefined;
  }

  if (state === "pending") {
    rows.push(wideRow("Reading the quotas…"));
  } else if (accounts.length === 0) {
    rows.push(wideRow(`<strong>${NO_QUOTAS.title}</strong>`), wideRow(htmlText(NO_QUOTAS.hint)));
  }

  if (updatedAt !== undefined) {
    const zone = accounts.length === 0 ? timeZone() : `all times ${timeZone()}`;
    rows.push(wideRow(`Updated ${moment(updatedAt)} (${zone})`));
  }

  return ["<table>", ...rows, "</table>"].join("\n");
}

/**
 * The rows of one account: its heading, its limits, then its saved resets.
 */
function accountRows(title: string, account: AccountQuota): string[] {
  return [
    wideRow(`<strong>${escapeHtml(title)}</strong>`),
    ...account.limits.map((limit) =>
      quotaRow(limitTitle(limit), bar(limit.usedFraction), usedText(limit), resetText(limit)),
    ),
    ...(account.limits.length === 0 ? [wideRow("No limits reported")] : []),
    ...savedResetsRows(account).map((row) => quotaRow(row.title, "", row.usable, row.expiry)),
  ];
}

/**
 * A row with one cell across all columns. `content` is HTML.
 */
function wideRow(content: string): string {
  return `<tr><td colspan="4">${content}</td></tr>`;
}

/**
 * A row with a cell in each column. Only the title may wrap. VS Code allows no styles
 * here, so the other texts get non-breaking spaces, which also separate the columns.
 */
function quotaRow(title: string, bar: string, amount: string, time: string = ""): string {
  const fixed = (text: string): string => escapeHtml(text).replaceAll(" ", "&nbsp;");
  return (
    `<tr><td>${escapeHtml(title)}&nbsp;&nbsp;</td><td>${fixed(bar)}&nbsp;&nbsp;</td>` +
    `<td align="right">${fixed(amount)}&nbsp;&nbsp;</td><td>${fixed(time)}</td></tr>`
  );
}
