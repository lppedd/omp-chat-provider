import type { Disposable, LogOutputChannel } from "vscode";
import { Inject } from "@lppedd/di-wise-neo";
import { commands, window } from "vscode";
import { errorMessage, plainText } from "../shared.ts";
import { ILog } from "../injectionTokens.ts";
import { ManagementWizard } from "../wizard/managementWizard.ts";
import { CommandId } from "./commandId.ts";
import { GatewaySetup } from "./gatewaySetup.ts";

/**
 * Registers the extension's commands. Those that ask the user something start the wizard at
 * the matching step.
 */
export class Commands {
  private readonly registrations: Disposable[] = [];

  constructor(
    @Inject(ManagementWizard) private readonly wizard: ManagementWizard,
    @Inject(GatewaySetup) private readonly gatewaySetup: GatewaySetup,
    @Inject(ILog) private readonly log: LogOutputChannel,
  ) {}

  register(): void {
    this.registrations.push(
      commands.registerCommand(CommandId.Manage, async () => this.run(this.wizard.manage())),
      commands.registerCommand(CommandId.Configure, async () => this.run(this.wizard.configure())),
      commands.registerCommand(CommandId.SetToken, async () => this.run(this.wizard.setToken())),
      commands.registerCommand(CommandId.Refresh, async () => this.run(this.gatewaySetup.refresh())),
      commands.registerCommand(CommandId.ShowQuotas, async () => this.run(this.wizard.showQuotas())),
      commands.registerCommand(CommandId.SetUtilityModel, async () => this.run(this.wizard.setUtilityModel())),
      commands.registerCommand(CommandId.ClearToken, async () => this.run(this.gatewaySetup.clearToken())),
      commands.registerCommand(CommandId.ShowLogs, async () => this.log.show()),
    );
  }

  dispose(): void {
    for (const registration of this.registrations) {
      registration.dispose();
    }
  }

  /**
   * Waits for a command and shows its error. VS Code does so only if the command was
   * started from its own interface.
   */
  private async run(command: Promise<unknown>): Promise<void> {
    try {
      await command;
    } catch (error) {
      this.log.error(errorMessage(error));
      void window.showErrorMessage(plainText(errorMessage(error)));
    }
  }
}
