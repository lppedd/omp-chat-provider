import type { AccountQuota, QuotaLimit, SavedResets } from "../gateway/protocol.ts";
import type { Quotas } from "./quotas.ts";
import { type Html, messageHtml, safeHtml } from "../html.ts";
import { moment, timeZone } from "../time.ts";
import { accountTitles, limitTitle, NO_QUOTAS, outdatedText, resetText, savedResetsTexts, usedText } from "./format.ts";

/**
 * The size of a bar in pixels.
 */
const BAR_WIDTH = 80;
const BAR_HEIGHT = 6;

/**
 * The least width of a part of a bar. An empty table can't be narrower.
 */
const MIN_PART_WIDTH = 4;

/**
 * The color of the unused part of a bar, a transparent gray that is visible in light and
 * dark themes.
 */
const UNUSED_COLOR = "#8886";

/**
 * The space between two columns. VS Code allows no styles for cells.
 */
const COLUMN_GAP = "\u00A0\u00A0";

/**
 * An empty row, which separates the accounts, and the last line from them.
 */
const ROW_GAP = safeHtml`<tr><td height="4"></td></tr>`;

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
export function quotaTable(quotas: Quotas): Html | undefined {
  const { accounts, updatedAt, state } = quotas;

  if (accounts.length === 0 && state === "outdated") {
    return undefined;
  }

  const titles = accountTitles(accounts);
  const groups = accounts.map((account, index) => accountRows(titles[index]!, account));

  if (state === "pending") {
    groups.push([wideRow("Reading the quotas…")]);
  } else if (accounts.length === 0) {
    groups.push([wideRow(safeHtml`<strong>${NO_QUOTAS.title}</strong>`), wideRow(messageHtml(NO_QUOTAS.hint))]);
  }

  if (updatedAt !== undefined) {
    const zone = accounts.length === 0 ? timeZone() : `all times ${timeZone()}`;
    // OMP answers even if it has only old numbers for an account.
    const verb = accounts.some((account) => account.outdatedSince !== undefined) ? "Last checked" : "Updated";
    groups.push([wideRow(secondary(`${verb} ${moment(updatedAt)} (${zone})`))]);
  }

  const rows = groups.flatMap((group, index) => (index === 0 ? group : [ROW_GAP, ...group]));
  return safeHtml`<table>${rows}</table>`;
}

/**
 * The rows of one account: its heading, its limits, its saved resets, then since when they
 * are outdated.
 */
function accountRows(title: string, account: AccountQuota): Html[] {
  const { limits, savedResets } = account;
  const outdated = outdatedText(account);
  return [
    wideRow(safeHtml`<strong>${title}</strong>`),
    ...limits.map(limitRow),
    ...(limits.length === 0 ? [wideRow("No limits reported")] : []),
    ...(savedResets === undefined ? [] : [savedResetsRow(savedResets)]),
    ...(outdated === undefined ? [] : [wideRow(secondary(outdated))]),
  ];
}

function limitRow(limit: QuotaLimit): Html {
  const { usedFraction } = limit;
  const usedBar = usedFraction === undefined ? undefined : bar(usedFraction);
  return quotaRow(limitTitle(limit), usedBar, usedText(limit), resetText(limit));
}

function savedResetsRow(resets: SavedResets): Html {
  const { title, usable, expiry } = savedResetsTexts(resets);
  return quotaRow(title, undefined, usable, expiry);
}

/**
 * A row with one cell across all columns.
 */
function wideRow(content: string | Html): Html {
  return safeHtml`<tr><td colspan="4">${content}</td></tr>`;
}

/**
 * A row with a cell in each column. Only the title may wrap.
 *
 * If the texts are too long for the tooltip, VS Code makes the other cells narrower,
 * and the two parts of a bar would end up one below the other.
 * An empty table as wide as the bar prevents that. The `width` of a cell doesn't.
 */
function quotaRow(title: string, usedBar: Html | undefined, amount: string, time: string = ""): Html {
  const cells = [
    safeHtml`<td>${title}${COLUMN_GAP}</td>`,
    usedBar === undefined ? safeHtml`<td></td>` : safeHtml`<td><table width="${BAR_WIDTH}"></table>${usedBar}</td>`,
    safeHtml`<td align="right">${COLUMN_GAP}${unbroken(amount)}</td>`,
    safeHtml`<td>${secondary(COLUMN_GAP + unbroken(time))}</td>`,
  ];
  return safeHtml`<tr>${cells}</tr>`;
}

/**
 * Draws a bar. It turns yellow at 90%, as OMP's own warnings do, and red once nothing is left.
 * Only a limit that is used up gets a full bar, and only one that is untouched an empty one.
 *
 * The colors are those of VS Code's charts.
 * The bars of VS Code's own chat have the color of the focus border instead of blue.
 * In the dark high contrast theme, that is an orange
 * which is hard to tell from the yellow and the red.
 */
function bar(usedFraction: number): Html {
  if (usedFraction <= 0) {
    return barPart(BAR_WIDTH, UNUSED_COLOR);
  }

  if (usedFraction >= 1) {
    return barPart(BAR_WIDTH, "var(--vscode-charts-red)");
  }

  // Rounded like the text next to it, so that "90% used" never has a blue bar.
  const color = Math.round(usedFraction * 100) >= 90 ? "var(--vscode-charts-yellow)" : "var(--vscode-charts-blue)";
  const used = Math.min(BAR_WIDTH - MIN_PART_WIDTH, Math.max(MIN_PART_WIDTH, Math.round(usedFraction * BAR_WIDTH)));
  return safeHtml`${barPart(used, color)}${barPart(BAR_WIDTH - used, UNUSED_COLOR)}`;
}

/**
 * One part of a bar. VS Code allows styles only for a `<span>`, and none that sets a size.
 * So an empty table does that.
 * An image could be narrower, but as soon as VS Code has loaded one,
 * it lets the tooltip grow to 700 pixels.
 *
 * The parts have no round ends.
 * VS Code can only round all corners of a `<span>`, also where the two parts meet,
 * and the bar would look like two.
 */
function barPart(width: number, color: string): Html {
  return safeHtml`<span style="background-color:${color};display:inline-block;"><table width="${width}" height="${BAR_HEIGHT}"></table></span>`;
}

/**
 * Text that matters less than the rest.
 */
function secondary(text: string): Html {
  return safeHtml`<span style="color:var(--vscode-descriptionForeground);">${text}</span>`;
}

/**
 * Replaces the spaces and line breaks, so that the text stays on one line.
 */
function unbroken(text: string): string {
  return text.replace(/\s+/g, "\u00A0");
}
