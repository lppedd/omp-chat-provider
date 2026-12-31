import type { Disposable, LogOutputChannel } from "vscode";
import { Inject } from "@lppedd/di-wise-neo";
import { commands, window } from "vscode";
import { describeError } from "../log.ts";
import { errorMessage, plainText } from "../shared.ts";
import { ILog } from "../injectionTokens.ts";
import { ManagementWizard } from "../wizard/managementWizard.ts";
import { CommandId } from "./commandId.ts";
import { GatewayConnection } from "./gatewayConnection.ts";
import { GatewaySetup } from "./gatewaySetup.ts";

/**
 * Tells VS Code whether **Retry Connection** takes the place of **Refresh Models** in the
 * Command Palette. `package.json` has the conditions. A command's title is fixed there,
 * so these are two commands that do the same.
 */
const CAN_RETRY_KEY = "ompChatProvider.canRetryConnection";

/**
 * Registers the extension's commands. Those that ask the user something start the wizard
 * at the matching step.
 */
export class Commands {
  private readonly registrations: Disposable[] = [];

  constructor(
    @Inject(ManagementWizard) private readonly wizard: ManagementWizard,
    @Inject(GatewaySetup) private readonly gatewaySetup: GatewaySetup,
    @Inject(GatewayConnection) private readonly connection: GatewayConnection,
    @Inject(ILog) private readonly log: LogOutputChannel,
  ) {}

  register(): void {
    const { wizard, gatewaySetup } = this;
    this.add(CommandId.Manage, async () => wizard.openMenu());
    this.add(CommandId.Configure, async () => wizard.openConnectionSetup());
    this.add(CommandId.SetToken, async () => wizard.openTokenSetup());
    this.add(CommandId.RefreshModels, async () => gatewaySetup.refresh());
    this.add(CommandId.RetryConnection, async () => gatewaySetup.refresh());
    this.add(CommandId.ShowQuotas, async () => wizard.openQuotas());
    this.add(CommandId.SetUtilityModels, async () => wizard.openUtilityModelSetup());
    this.add(CommandId.ClearToken, async () => gatewaySetup.clearToken());
    this.add(CommandId.CheckThinking, async () => wizard.openSavedThinking());
    this.add(CommandId.ShowLogs, async () => this.log.show());
    this.registrations.push(this.connection.onDidChangeState(() => this.updatePalette()));

    // After a restart of the extension host, VS Code still has the value from before,
    // which may be wrong by now.
    this.updatePalette();
  }

  dispose(): void {
    for (const registration of this.registrations) {
      registration.dispose();
    }
  }

  private updatePalette(): void {
    void commands.executeCommand("setContext", CAN_RETRY_KEY, this.connection.canRetry);
  }

  /**
   * Registers a command that shows its error. VS Code does so only if the command was
   * started from its own interface.
   */
  private add(id: CommandId, action: () => Promise<unknown>): void {
    const run = async (): Promise<void> => {
      try {
        await action();
      } catch (error) {
        this.log.error(`[extension] ${id} failed: ${describeError(error)}`);
        void window.showErrorMessage(plainText(errorMessage(error)));
      }
    };

    this.registrations.push(commands.registerCommand(id, run));
  }
}
