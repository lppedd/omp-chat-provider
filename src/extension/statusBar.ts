import type { Disposable, StatusBarItem } from "vscode";
import { Inject } from "@lppedd/di-wise-neo";
import { MarkdownString, StatusBarAlignment, window } from "vscode";
import { CommandId } from "./commandId.ts";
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
 * accounts, and a click opens the extension's menu.
 */
export class StatusBar {
  private readonly item: StatusBarItem;
  private readonly subscriptions: Disposable[];

  constructor(@Inject(Quotas) private readonly quotas: Quotas) {
    this.item = window.createStatusBarItem("ompChatProvider.quotas", StatusBarAlignment.Right, 100);
    this.item.name = NAME;
    this.item.text = `${ICON} ${NAME}`;
    this.item.command = CommandId.Manage;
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
    const markdown = new MarkdownString(quotaTable(this.quotas));
    markdown.supportHtml = true;
    this.item.tooltip = markdown;
  }
}
