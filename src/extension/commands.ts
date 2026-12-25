import type { Disposable, LogOutputChannel, QuickPickItem } from "vscode";
import { Inject } from "@lppedd/di-wise-neo";
import { commands, window } from "vscode";
import { ModelRegistry } from "../chat/registry.ts";
import { QuotaStatusBar } from "../quota/statusBar.ts";
import { errorMessage } from "../shared.ts";
import { ILog } from "../tokens.ts";
import { ConnectionFlow } from "./connectionFlow.ts";
import { ConnectionSettings } from "./settings.ts";
import { UtilityModels } from "./utilityModels.ts";

/**
 * An entry of the menu.
 */
interface MenuEntry extends QuickPickItem {
  /**
   * The id of the command that runs when the entry is picked.
   */
  readonly command: string;
}

/**
 * The entries of the menu, in this order.
 */
const MENU: readonly MenuEntry[] = [
  {
    label: "$(plug) Configure Gateway Connection",
    command: "ompChatProvider.configure",
  },
  {
    label: "$(key) Set Gateway Token",
    command: "ompChatProvider.setToken",
  },
  {
    label: "$(refresh) Refresh Models",
    command: "ompChatProvider.refresh",
  },
  {
    label: "$(graph) Show Quotas",
    command: "ompChatProvider.showQuotas",
  },
  {
    label: "$(sparkle) Set Utility Model",
    command: "ompChatProvider.setUtilityModel",
  },
  {
    label: "$(trash) Clear Stored Gateway Token",
    command: "ompChatProvider.clearToken",
  },
  {
    label: "$(output) Show Logs",
    command: "ompChatProvider.showLogs",
  },
];

/**
 * Registers the extension's commands, and shows most of them in one menu, **OMP Chat
 * Provider: Manage Provider**.
 */
export class Commands {
  private readonly registrations: Disposable[] = [];

  constructor(
    @Inject(ConnectionFlow) private readonly connectionFlow: ConnectionFlow,
    @Inject(ConnectionSettings) private readonly settings: ConnectionSettings,
    @Inject(ModelRegistry) private readonly registry: ModelRegistry,
    @Inject(UtilityModels) private readonly utilityModels: UtilityModels,
    @Inject(QuotaStatusBar) private readonly quotaStatusBar: QuotaStatusBar,
    @Inject(ILog) private readonly log: LogOutputChannel,
  ) {}

  register(): void {
    this.registrations.push(
      commands.registerCommand("ompChatProvider.manage", async () => this.manage()),
      commands.registerCommand("ompChatProvider.configure", async () => this.connectionFlow.configure()),
      commands.registerCommand("ompChatProvider.setToken", async () => this.connectionFlow.setToken()),
      commands.registerCommand("ompChatProvider.refresh", async () => this.connectionFlow.refresh()),
      commands.registerCommand("ompChatProvider.showQuotas", async () => this.quotaStatusBar.showList()),
      commands.registerCommand("ompChatProvider.setUtilityModel", async () => this.utilityModels.pick()),
      commands.registerCommand("ompChatProvider.clearToken", async () => this.connectionFlow.clearToken()),
      commands.registerCommand("ompChatProvider.showLogs", async () => this.log.show()),
    );
  }

  dispose(): void {
    for (const registration of this.registrations) {
      registration.dispose();
    }
  }

  /**
   * Shows the menu. Its placeholder tells whether the gateway is connected.
   */
  private async manage(): Promise<void> {
    const { error, models } = this.registry;
    const picked = await window.showQuickPick(MENU, {
      title: "OMP Chat Provider",
      placeHolder: error === undefined ? `${models.length} chat models from ${this.settings.url}` : errorMessage(error),
    });

    if (picked !== undefined) {
      await commands.executeCommand(picked.command);
    }
  }
}
