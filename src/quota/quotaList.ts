import type { QuickPickItem } from "vscode";
import type { AccountQuota } from "../gateway/protocol.ts";
import { Inject } from "@lppedd/di-wise-neo";
import { commands, QuickPickItemKind, window } from "vscode";
import { CommandId } from "../extension/commandId.ts";
import { errorMessage, plainText } from "../shared.ts";
import { accountTitle, bar, limitTitle, NO_QUOTAS, resetText, savedResetsRows, timeZone, usedText } from "./format.ts";
import { Quotas } from "./quotas.ts";

/**
 * Shows the quotas of all accounts as a list, with more details than the tooltip of the item
 * in the status bar.
 */
export class QuotaList {
  constructor(@Inject(Quotas) private readonly quotas: Quotas) {}

  /**
   * Reads the quotas again and shows them in a list. The limits are only there to be
   * read. The last entry leads to the other commands.
   */
  async show(): Promise<void> {
    const items = this.quotas.refresh().then(() => listItems(this.quotas));
    const picked = await window.showQuickPick(items, {
      title: "OMP Quotas",
      placeHolder: `Limits of the accounts behind your OMP gateway (all times ${timeZone()})`,
      matchOnDescription: true,
    });

    if (picked?.command !== undefined) {
      await commands.executeCommand(picked.command);
    }
  }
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
            detail: plainText(errorMessage(error)),
          },
        ]),
    ...(accounts.length === 0 && error === undefined
      ? [
          {
            label: NO_QUOTAS.title,
            detail: plainText(NO_QUOTAS.hint),
          },
        ]
      : []),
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
      detail: 'To use one, run "omp usage reset" in a terminal.',
    })),
    ...notes.map((note) => ({ label: `$(info) ${note}` })),
  ];
}
