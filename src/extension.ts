import type { ExtensionContext } from "vscode";
import { createContainer } from "@lppedd/di-wise-neo";
import { lm, window, workspace } from "vscode";
import { OmpChatProvider } from "./chat/provider.ts";
import { ModelRegistry } from "./chat/registry.ts";
import { ReplyStore } from "./chat/replyStore.ts";
import { Commands } from "./extension/commands.ts";
import { GatewaySetup } from "./extension/gatewaySetup.ts";
import { ConnectionSettings, TOKEN_KEY } from "./extension/settings.ts";
import { UtilityModels } from "./extension/utilityModels.ts";
import { Quotas } from "./quota/quotas.ts";
import { StatusBar } from "./extension/statusBar.ts";
import { IConnection, IExtensionContext, ILog, INoticeSource } from "./tokens.ts";
import { Panel } from "./wizard/panel.ts";
import { ManagementWizard } from "./wizard/managementWizard.ts";

/**
 * Called by VS Code once, shortly after it has started.
 *
 * This is the only place that knows all components. It registers them in a container,
 * which creates each one when it is first needed, together with everything its
 * constructor asks for. It then connects them to VS Code and tries to reach the gateway.
 */
export function activate(context: ExtensionContext): void {
  const log = window.createOutputChannel("OMP Chat Provider", { log: true });
  const container = createContainer({ defaultScope: "Container" })
    .register(IExtensionContext, { useValue: context })
    .register(ILog, { useValue: log })
    .register(IConnection, { useExisting: ConnectionSettings })
    .register(ConnectionSettings)
    .register(ModelRegistry)
    .register(ReplyStore)
    .register(UtilityModels)
    .register(GatewaySetup)
    .register(Quotas)
    .register(INoticeSource, { useExisting: ModelRegistry })
    .register(INoticeSource, { useExisting: Quotas })
    .register(StatusBar)
    .register(OmpChatProvider)
    .register(Panel)
    .register(ManagementWizard)
    .register(Commands);

  const registry = container.resolve(ModelRegistry);
  const provider = container.resolve(OmpChatProvider);
  const utilityModels = container.resolve(UtilityModels);

  const reconnect = (): void => {
    registry.reset();
    void registry.refresh(true);
  };

  container.resolve(Commands).register();
  // Nothing else needs the item, and it shows itself when it is created.
  container.resolve(StatusBar);
  context.subscriptions.push(
    { dispose: () => void container.dispose() },
    lm.registerLanguageModelChatProvider("omp", provider),
    workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("ompChatProvider.gatewayUrl")) {
        reconnect();
      }

      if (utilityModels.isAffected((section) => event.affectsConfiguration(section))) {
        provider.republish();
      }
    }),
    // Also fires in the other windows, which share the token.
    context.secrets.onDidChange(({ key }) => {
      if (key === TOKEN_KEY) {
        reconnect();
      }
    }),
    log,
  );

  void container.resolve(ReplyStore).prune();
  void container.resolve(GatewaySetup).welcome();
}
