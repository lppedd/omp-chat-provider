import type { Disposable, LogOutputChannel } from "vscode";
import { Inject } from "@lppedd/di-wise-neo";
import { commands } from "vscode";
import { ILog } from "../tokens.ts";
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
      commands.registerCommand(CommandId.Manage, async () => this.wizard.manage()),
      commands.registerCommand(CommandId.Configure, async () => this.wizard.configure()),
      commands.registerCommand(CommandId.SetToken, async () => this.wizard.setToken()),
      commands.registerCommand(CommandId.Refresh, async () => this.gatewaySetup.refresh()),
      commands.registerCommand(CommandId.ShowQuotas, async () => this.wizard.showQuotas()),
      commands.registerCommand(CommandId.SetUtilityModel, async () => this.wizard.setUtilityModel()),
      commands.registerCommand(CommandId.ClearToken, async () => this.gatewaySetup.clearToken()),
      commands.registerCommand(CommandId.ShowLogs, async () => this.log.show()),
    );
  }

  dispose(): void {
    for (const registration of this.registrations) {
      registration.dispose();
    }
  }
}
