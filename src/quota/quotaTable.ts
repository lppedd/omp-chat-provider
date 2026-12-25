import type { AccountQuota } from "../gateway/protocol.ts";
import { escapeHtml } from "../html.ts";
import { accountTitle, bar, limitTitle, resetText, savedResetsRows, usedText } from "./format.ts";

/**
 * Writes the quotas as a table. All accounts share it, which keeps the columns aligned.
 *
 * It is HTML, because a cell can't span several columns in Markdown. An account's name is
 * usually longer than those of its limits. In the first column alone, it would take the
 * room of the others, as VS Code makes a tooltip at most 500 pixels wide.
 *
 * Only the names of accounts and limits may wrap. VS Code allows no styles here, so the
 * other texts get non-breaking spaces, which also separate the columns.
 */
export function quotaTable(accounts: readonly AccountQuota[]): string {
  const wide = (content: string): string => `<tr><td colspan="4">${content}</td></tr>`;
  const fixed = (text: string): string => escapeHtml(text).replaceAll(" ", "&nbsp;");

  const row = (title: string, bar: string, amount: string, time = ""): string =>
    `<tr><td>${escapeHtml(title)}&nbsp;&nbsp;</td><td>${fixed(bar)}&nbsp;&nbsp;</td>` +
    `<td align="right">${fixed(amount)}&nbsp;&nbsp;</td><td>${fixed(time)}</td></tr>`;

  const rows = accounts.flatMap((account) => [
    wide(`<strong>${escapeHtml(accountTitle(account))}</strong>`),
    ...account.limits.map((limit) =>
      row(limitTitle(limit), bar(limit.usedFraction), usedText(limit), resetText(limit)),
    ),
    ...(account.limits.length === 0 ? [wide("No limits reported")] : []),
    ...savedResetsRows(account).map(({ title, usable, expiry }) => row(title, "", usable, expiry)),
  ]);
  return ["<table>", ...rows, "</table>"].join("\n");
}
