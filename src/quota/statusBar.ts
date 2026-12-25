import type { Disposable, QuickPickItem, StatusBarItem } from "vscode";
import type { AccountQuota } from "../gateway/protocol.ts";
import { Inject } from "@lppedd/di-wise-neo";
import { commands, MarkdownString, QuickPickItemKind, StatusBarAlignment, window } from "vscode";
import { CommandId } from "../extension/commandId.ts";
import { errorMessage } from "../shared.ts";
import { accountTitle, bar, limitTitle, moment, resetText, savedResetsText, usedText } from "./format.ts";
import { Quotas } from "./quotas.ts";

/**
 * What the item is called, both in the status bar and in the menu that hides its items.
 */
const NAME = "OMP Chat Provider";

/**
 * The glyph from `media/glyph.svg`. `package.json` defines it under `icons`.
 */
const ICON = "$(omp-chat-provider)";
const NO_QUOTAS = "OMP reports no quotas for your accounts.";

/**
 * The "OMP Chat Provider" item in the status bar. Pointing at it shows the quotas of all
 * accounts, and a click opens them as a list.
 */
export class QuotaStatusBar {
  private readonly item: StatusBarItem;
  private readonly subscriptions: Disposable[];

  constructor(@Inject(Quotas) private readonly quotas: Quotas) {
    this.item = window.createStatusBarItem("ompChatProvider.quotas", StatusBarAlignment.Right, 100);
    this.item.name = NAME;
    this.item.text = `${ICON} ${NAME}`;
    this.item.command = CommandId.ShowQuotas;
    this.subscriptions = [this.item, quotas.onDidChange(() => this.render())];
    this.render();
    this.item.show();
  }

  dispose(): void {
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
  }

  /**
   * Reads the quotas again and shows them in a list. The limits are only there to be
   * read. The last entry leads to the other commands.
   */
  async showList(): Promise<void> {
    const items = this.quotas.refresh().then(() => listItems(this.quotas));
    const picked = await window.showQuickPick(items, {
      title: "OMP Quotas",
      placeHolder: "Limits of the accounts behind your OMP gateway",
      matchOnDescription: true,
    });

    if (picked?.command !== undefined) {
      await commands.executeCommand(picked.command);
    }
  }

  /**
   * Rebuilds the tooltip. VS Code offers no way to do this when it opens, so it is always
   * kept ready.
   */
  private render(): void {
    const markdown = new MarkdownString(tooltip(this.quotas));
    markdown.supportHtml = true;
    this.item.tooltip = markdown;
  }
}

/**
 * Writes the tooltip in Markdown, with the quotas as an HTML table.
 */
function tooltip({ accounts, updatedAt, error }: Quotas): string {
  const parts = [`**${NAME}**`];

  if (error !== undefined) {
    parts.push(escapeMarkdown(errorMessage(error)));
  }

  if (accounts.length > 0) {
    parts.push(quotaTable(accounts));
  } else if (error === undefined) {
    parts.push(updatedAt === undefined ? "Reading the quotas…" : NO_QUOTAS);
  }

  if (updatedAt !== undefined) {
    parts.push(`Updated ${moment(updatedAt)}. Click for details.`);
  }

  return parts.join("\n\n");
}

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
function quotaTable(accounts: readonly AccountQuota[]): string {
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

/**
 * The texts for an account's saved resets, or nothing if it has none.
 */
function savedResetsRows({ savedResets }: AccountQuota): Array<ReturnType<typeof savedResetsText>> {
  return savedResets === undefined ? [] : [savedResetsText(savedResets)];
}

/**
 * An entry of the list.
 */
type ListItem = QuickPickItem & {
  /**
   * The command that runs when the entry is picked. Without one, nothing happens.
   */
  readonly command?: CommandId;
};

/**
 * The entries of the list, grouped by account.
 */
function listItems({ accounts, error }: Quotas): ListItem[] {
  return [
    ...(error === undefined
      ? []
      : [
          {
            label: "$(warning) Quotas are not up to date",
            detail: errorMessage(error),
          },
        ]),
    ...(accounts.length === 0 && error === undefined ? [{ label: NO_QUOTAS }] : []),
    ...accounts.flatMap((account) => [
      {
        label: accountTitle(account),
        kind: QuickPickItemKind.Separator,
      },
      ...accountItems(account),
    ]),
    { label: "", kind: QuickPickItemKind.Separator },
    {
      label: "$(gear) Manage OMP Chat Provider…",
      command: CommandId.Manage,
    },
  ];
}

/**
 * The entries of one account: its limits, its saved resets, then what OMP notes about them.
 */
function accountItems(account: AccountQuota): ListItem[] {
  const { limits, notes } = account;
  return [
    ...limits.map((limit) => {
      const details = [bar(limit.usedFraction), ...limit.notes].filter((part) => part !== "");
      return {
        label: limitTitle(limit),
        description: [usedText(limit), resetText(limit)].filter((part) => part !== undefined).join(" · "),
        ...(details.length === 0 ? {} : { detail: details.join("  ") }),
      };
    }),
    ...(limits.length === 0 ? [{ label: "No limits reported" }] : []),
    ...savedResetsRows(account).map(({ title, usable, expiry }) => ({
      label: title,
      description: [usable, expiry].filter((part) => part !== undefined).join(" · "),
      detail: "To use one, run `omp usage reset` in a terminal.",
    })),
    ...notes.map((note) => ({ label: `$(info) ${note}` })),
  ];
}

/**
 * Takes away the special meaning of Markdown characters. Error messages can come from
 * outside and must not add links.
 */
function escapeMarkdown(text: string): string {
  return escapeHtml(text.replace(/[\\`*_{}[\]()#+\-.!|~]/g, "\\$&"));
}

/**
 * Takes away the special meaning of HTML characters. Account and limit names come from
 * outside and must not add elements. Line breaks become spaces, because an empty line
 * would end the table.
 */
function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/\s+/g, " ");
}
