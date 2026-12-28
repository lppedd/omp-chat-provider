import type { Disposable, StatusBarItem } from "vscode";
import type { NoticeSource } from "../notices.ts";
import { Inject, InjectAll } from "@lppedd/di-wise-neo";
import { MarkdownString, StatusBarAlignment, window } from "vscode";
import { Quotas } from "../quota/quotas.ts";
import { quotaTable } from "../quota/quotaTable.ts";
import { INoticeSource } from "../injectionTokens.ts";
import { CommandId } from "./commandId.ts";
import { noticeTable, sortNotices } from "./noticeTable.ts";

/**
 * What the item is called, both in the status bar and in the menu that hides its items.
 */
const NAME = "OMP Chat Provider";

/**
 * The glyph from `media/glyph.svg`. `package.json` defines it under `icons`.
 */
const ICON = "$(omp-chat-provider)";

/**
 * The line between the notices and the quotas, with an empty table to keep them apart.
 *
 * In tooltips, VS Code moves what follows a line 4 pixels up.
 * Paragraphs have enough space around them for that, but tables have none,
 * so the quotas would overlap the line.
 * The empty table makes up for the 4 pixels and adds 4 more,
 * which leaves as much space below the line as above it.
 *
 * An empty paragraph would look the same today, but its space is up to VS Code's styles.
 */
const DIVIDER = '\n<hr>\n<table height="8"></table>\n';

/**
 * The "OMP Chat Provider" item in the status bar. Pointing at it shows what the user
 * should know at the moment, then the quotas of all accounts. A click opens the
 * extension's menu.
 */
export class StatusBar {
  private readonly item: StatusBarItem;
  private readonly subscriptions: Disposable[];

  /**
   * The HTML of the tooltip.
   */
  private tooltip: string | undefined;

  constructor(
    @InjectAll(INoticeSource) private readonly sources: readonly NoticeSource[],
    @Inject(Quotas) private readonly quotas: Quotas,
  ) {
    this.item = window.createStatusBarItem("ompChatProvider.quotas", StatusBarAlignment.Right, 100);
    this.item.name = NAME;
    this.item.command = CommandId.Manage;
    this.subscriptions = [
      this.item,
      // The quotas are one of the sources, and their event also stands for new numbers.
      ...sources.map((source) => source.onDidChangeNotices(() => this.render())),
    ];
    this.render();
  }

  /**
   * Puts the item into the status bar, where it stays until this is disposed.
   */
  show(): void {
    this.item.show();
  }

  dispose(): void {
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
  }

  /**
   * Updates the icon and the tooltip. VS Code doesn't say when it opens the tooltip, so
   * it is always kept ready.
   */
  private render(): void {
    const notices = sortNotices(this.sources.flatMap((source) => source.notices));
    const error = notices.find((notice) => notice.severity === "error");
    this.item.text = `${error === undefined ? ICON : "$(error)"} ${NAME}`;
    // Screen readers don't read icons.
    this.item.accessibilityInformation = {
      label: error === undefined ? NAME : `${NAME}, error: ${error.title}`,
    };

    const tables = [notices.length === 0 ? undefined : noticeTable(notices), quotaTable(this.quotas)];
    const tooltip = tables
      .filter((table) => table !== undefined)
      .map((table) => table.code)
      .join(DIVIDER);

    // An open tooltip would flicker with every attempt to reconnect.
    if (tooltip !== this.tooltip) {
      const markdown = new MarkdownString(tooltip);
      markdown.supportHtml = true;
      this.item.tooltip = markdown;
      this.tooltip = tooltip;
    }
  }
}
