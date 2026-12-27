import type { Container } from "@lppedd/di-wise-neo";
import type { ExtensionContext } from "vscode";
import process from "node:process";
import { createContainer } from "@lppedd/di-wise-neo";
import { env, lm, version, window } from "vscode";
import { hasThinkingParts } from "./chat/host.ts";
import { OmpChatProvider } from "./chat/provider.ts";
import { ModelRegistry } from "./chat/registry.ts";
import { ReplyStore } from "./chat/replyStore.ts";
import { Commands } from "./extension/commands.ts";
import { GatewayConnection } from "./extension/gatewayConnection.ts";
import { GatewaySetup } from "./extension/gatewaySetup.ts";
import { StoredGatewayEndpoint } from "./extension/storedGatewayEndpoint.ts";
import { ExtensionSettings } from "./extension/settings.ts";
import { UtilityModels } from "./extension/utilityModels.ts";
import { Quotas } from "./quota/quotas.ts";
import { StatusBar } from "./extension/statusBar.ts";
import { IExtensionContext, IGatewayEndpoint, ILog, INoticeSource } from "./injectionTokens.ts";
import { GatewayLauncher } from "./launch/gatewayLauncher.ts";
import { Panel } from "./wizard/panel.ts";
import { ManagementWizard } from "./wizard/managementWizard.ts";

/**
 * Holds all components while the extension is active.
 */
let container: Container | undefined;

/**
 * Called by VS Code once, shortly after it has started.
 *
 * This is the only place that knows all components. It registers them in a container,
 * which creates each one when it is first needed, together with everything its
 * constructor asks for. It then connects them to VS Code and tries to reach the gateway.
 */
export function activate(context: ExtensionContext): void {
  const log = window.createOutputChannel("OMP Chat Provider", { log: true });
  context.subscriptions.push(log);

  const { version: ownVersion } = context.extension.packageJSON as { version: string };
  const remote = env.remoteName === undefined ? "" : `, remote (${env.remoteName})`;
  log.info(
    `[extension] OMP Chat Provider ${ownVersion}, VS Code ${version}, ${process.platform} ${process.arch}${remote}`,
  );

  if (!hasThinkingParts) {
    log.warn("[extension] This version of VS Code has no thinking parts, so thinking is not shown.");
  }

  container = createContainer({ defaultScope: "Container" })
    .register(IExtensionContext, { useValue: context })
    .register(ILog, { useValue: log })
    .register(IGatewayEndpoint, { useExisting: StoredGatewayEndpoint })
    .register(ExtensionSettings)
    .register(StoredGatewayEndpoint)
    .register(GatewayLauncher)
    .register(GatewayConnection)
    .register(ModelRegistry)
    .register(ReplyStore)
    .register(UtilityModels)
    .register(GatewaySetup)
    .register(Quotas)
    .register(INoticeSource, { useExisting: GatewayConnection })
    .register(INoticeSource, { useExisting: Quotas })
    .register(StatusBar)
    .register(OmpChatProvider)
    .register(Panel)
    .register(ManagementWizard)
    .register(Commands);

  context.subscriptions.push(
    lm.registerLanguageModelChatProvider("omp-chat-provider", container.resolve(OmpChatProvider)),
  );

  container.resolve(Commands).register();
  container.resolve(StatusBar).show();

  void container.resolve(ReplyStore).prune();
  void container.resolve(GatewaySetup).welcome();
}

/**
 * Called by VS Code when the extension stops.
 *
 * VS Code waits for the returned promise, for up to 5 seconds when it closes, but not for
 * anything in `context.subscriptions`. The components are therefore disposed here.
 * One that fails doesn't keep the others from finishing.
 */
export async function deactivate(): Promise<void> {
  if (container !== undefined) {
    await Promise.allSettled(container.dispose());
  }
}
