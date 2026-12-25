import type { Disposable, LogOutputChannel } from "vscode";
import { Inject } from "@lppedd/di-wise-neo";
import { commands, window } from "vscode";
import { describeError } from "../log.ts";
import { errorMessage, plainText } from "../shared.ts";
import { ILog } from "../injectionTokens.ts";
import { ManagementWizard } from "../wizard/managementWizard.ts";
import { CommandId } from "./commandId.ts";
import { GatewaySetup } from "./gatewaySetup.ts";

/**
 * Registers the extension's commands. Those that ask the user something start the wizard
 * at the matching step.
 */
export class Commands {
  private readonly registrations: Disposable[] = [];

  constructor(
    @Inject(ManagementWizard) private readonly wizard: ManagementWizard,
    @Inject(GatewaySetup) private readonly gatewaySetup: GatewaySetup,
    @Inject(ILog) private readonly log: LogOutputChannel,
  ) {}

  register(): void {
    const { wizard, gatewaySetup } = this;
    this.add(CommandId.Manage, async () => wizard.manage());
    this.add(CommandId.Configure, async () => wizard.configure());
    this.add(CommandId.SetToken, async () => wizard.setToken());
    this.add(CommandId.Refresh, async () => gatewaySetup.refresh());
    this.add(CommandId.ShowQuotas, async () => wizard.showQuotas());
    this.add(CommandId.SetUtilityModel, async () => wizard.setUtilityModel());
    this.add(CommandId.ClearToken, async () => gatewaySetup.clearToken());
    this.add(CommandId.ShowLogs, async () => this.log.show());
  }

  dispose(): void {
    for (const registration of this.registrations) {
      registration.dispose();
    }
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
