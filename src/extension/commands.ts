import type { Disposable, LogOutputChannel, QuickPickItem } from "vscode";
import { Inject } from "@lppedd/di-wise-neo";
import { commands, window } from "vscode";
import { ModelRegistry } from "../chat/registry.ts";
import { QuotaList } from "../quota/quotaList.ts";
import { errorMessage, plainText } from "../shared.ts";
import { ILog } from "../tokens.ts";
import { CommandId } from "./commandId.ts";
import { GatewaySetup } from "./gatewaySetup.ts";
import { ConnectionSettings } from "./settings.ts";
import { UtilityModels } from "./utilityModels.ts";

/**
 * An entry of the menu.
 */
interface MenuEntry extends QuickPickItem {
  /**
   * The command that runs when the entry is picked.
   */
  readonly command: CommandId;
}

/**
 * The entries of the menu, in this order.
 */
const MENU: readonly MenuEntry[] = [
  {
    label: "$(plug) Configure Gateway Connection",
    command: CommandId.Configure,
  },
  {
    label: "$(key) Set Gateway Token",
    command: CommandId.SetToken,
  },
  {
    label: "$(refresh) Refresh Models",
    command: CommandId.Refresh,
  },
  {
    label: "$(graph) Show Quotas",
    command: CommandId.ShowQuotas,
  },
  {
    label: "$(sparkle) Set Utility Model",
    command: CommandId.SetUtilityModel,
  },
  {
    label: "$(trash) Clear Stored Gateway Token",
    command: CommandId.ClearToken,
  },
  {
    label: "$(output) Show Logs",
    command: CommandId.ShowLogs,
  },
];

/**
 * Registers the extension's commands, and shows most of them in one menu, **OMP Chat
 * Provider: Manage Provider**.
 */
export class Commands {
  private readonly registrations: Disposable[] = [];

  constructor(
    @Inject(GatewaySetup) private readonly gatewaySetup: GatewaySetup,
    @Inject(ConnectionSettings) private readonly settings: ConnectionSettings,
    @Inject(ModelRegistry) private readonly registry: ModelRegistry,
    @Inject(UtilityModels) private readonly utilityModels: UtilityModels,
    @Inject(QuotaList) private readonly quotaList: QuotaList,
    @Inject(ILog) private readonly log: LogOutputChannel,
  ) {}

  register(): void {
    this.registrations.push(
      commands.registerCommand(CommandId.Manage, async () => this.manage()),
      commands.registerCommand(CommandId.Configure, async () => this.gatewaySetup.configure()),
      commands.registerCommand(CommandId.SetToken, async () => this.gatewaySetup.setToken()),
      commands.registerCommand(CommandId.Refresh, async () => this.gatewaySetup.refresh()),
      commands.registerCommand(CommandId.ShowQuotas, async () => this.quotaList.show()),
      commands.registerCommand(CommandId.SetUtilityModel, async () => this.utilityModels.pick()),
      commands.registerCommand(CommandId.ClearToken, async () => this.gatewaySetup.clearToken()),
      commands.registerCommand(CommandId.ShowLogs, async () => this.log.show()),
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
      placeHolder:
        error === undefined
          ? `${models.length} chat models from ${this.settings.url}`
          : plainText(`Error: ${errorMessage(error)}`),
    });

    if (picked !== undefined) {
      await commands.executeCommand(picked.command);
    }
  }
}
