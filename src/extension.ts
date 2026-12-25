import type { ExtensionContext } from "vscode";
import { createContainer } from "@lppedd/di-wise-neo";
import { lm, window, workspace } from "vscode";
import { OmpChatProvider } from "./chat/provider.ts";
import { ModelRegistry } from "./chat/registry.ts";
import { ReplyStore } from "./chat/replyStore.ts";
import { Commands } from "./extension/commands.ts";
import { ConnectionFlow } from "./extension/connectionFlow.ts";
import { ConnectionSettings } from "./extension/settings.ts";
import { UtilityModels } from "./extension/utilityModels.ts";
import { Quotas } from "./quota/quotas.ts";
import { QuotaStatusBar } from "./quota/statusBar.ts";
import { IConnection, IExtensionContext, ILog } from "./tokens.ts";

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
    .register(ConnectionFlow)
    .register(Quotas)
    .register(QuotaStatusBar)
    .register(OmpChatProvider)
    .register(Commands);

  const registry = container.resolve(ModelRegistry);
  const provider = container.resolve(OmpChatProvider);
  const utilityModels = container.resolve(UtilityModels);

  container.resolve(Commands).register();
  context.subscriptions.push(
    { dispose: () => void container.dispose() },
    lm.registerLanguageModelChatProvider("omp", provider),
    workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("ompChatProvider.gatewayUrl")) {
        registry.reset();
        void registry.refresh(true);
      }

      if (utilityModels.isAffected((section) => event.affectsConfiguration(section))) {
        provider.republish();
      }
    }),
    log,
  );

  void container.resolve(ReplyStore).prune();
  void container.resolve(ConnectionFlow).welcome();
}
