import type { Disposable, StatusBarItem } from "vscode";
import { Inject } from "@lppedd/di-wise-neo";
import { MarkdownString, StatusBarAlignment, window } from "vscode";
import { CommandId } from "./commandId.ts";
import { escapeHtml } from "../html.ts";
import { errorMessage } from "../shared.ts";
import { moment, NO_QUOTAS } from "../quota/format.ts";
import { Quotas } from "../quota/quotas.ts";
import { quotaTable } from "../quota/quotaTable.ts";

/**
 * What the item is called, both in the status bar and in the menu that hides its items.
 */
const NAME = "OMP Chat Provider";

/**
 * The glyph from `media/glyph.svg`. `package.json` defines it under `icons`.
 */
const ICON = "$(omp-chat-provider)";

/**
 * The "OMP Chat Provider" item in the status bar. Pointing at it shows the quotas of all
 * accounts, and a click opens them as a list.
 */
export class StatusBar {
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
 * Takes away the special meaning of Markdown characters. Error messages can come from
 * outside and must not add links.
 */
function escapeMarkdown(text: string): string {
  return escapeHtml(text.replace(/[\\`*_{}[\]()#+\-.!|~]/g, "\\$&"));
}
