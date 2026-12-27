import type { ProvideLanguageModelChatResponseOptions } from "vscode";
import type { OmpModel } from "../../src/chat/models.ts";
import type { Message, Part } from "./harness.ts";
import { createContainer } from "@lppedd/di-wise-neo";
import { EventEmitter } from "vscode";
import { OmpChatProvider } from "../../src/chat/provider.ts";
import { ModelRegistry } from "../../src/chat/registry.ts";
import { ReplyStore } from "../../src/chat/replyStore.ts";
import { GatewayConnection } from "../../src/extension/gatewayConnection.ts";
import { GatewayLauncher } from "../../src/launch/gatewayLauncher.ts";
import { GatewaySetup } from "../../src/extension/gatewaySetup.ts";
import { ExtensionSettings } from "../../src/extension/settings.ts";
import { UtilityModels } from "../../src/extension/utilityModels.ts";
import { Quotas } from "../../src/quota/quotas.ts";
import { StatusBar } from "../../src/extension/statusBar.ts";
import { IExtensionContext, IGatewayEndpoint, ILog, INoticeSource } from "../../src/injectionTokens.ts";

/**
 * Stands in for the launcher where nothing may be started.
 */
export const noLauncher = {
  recover: async () => false,
  canOffer: async () => false,
  onDidChange: () => ({ dispose() {} }),
} as never;

/**
 * Connects the extension's components to a gateway, without VS Code. Tests use it to list
 * models and to chat as VS Code would. It uses the same container as `activate`, but
 * replaces everything that would ask the user.
 */
export function createClient(url: string, token: string | undefined, storage: string = "/nonexistent") {
  const logs: string[] = [];
  const levels: string[] = [];
  const log = {
    logLevel: 3,
    debug: (line: string) => (log.logLevel <= 2 ? (levels.push("debug"), logs.push(line)) : undefined),
    info: (line: string) => (levels.push("info"), logs.push(line)),
    warn: (line: string) => (levels.push("warn"), logs.push(line)),
    error: (line: string) => (levels.push("error"), logs.push(line)),
  };
  const connectionChanged = new EventEmitter<void>();
  const endpoint = {
    url: url,
    token: token,
    getUrl: () => endpoint.url,
    getToken: async () => endpoint.token,
    onDidChange: connectionChanged.event,
  };
  const rejected = { count: 0 };
  const container = createContainer({ defaultScope: "Container" })
    .register(IExtensionContext, { useValue: { globalStorageUri: { fsPath: storage } } as never })
    .register(ILog, { useValue: log as never })
    .register(IGatewayEndpoint, { useValue: endpoint })
    .register(GatewaySetup, { useValue: { offerFix: async () => void rejected.count++ } as never })
    .register(ExtensionSettings)
    .register(GatewayLauncher, { useValue: noLauncher })
    .register(GatewayConnection)
    .register(ModelRegistry)
    .register(ReplyStore)
    .register(UtilityModels)
    .register(Quotas)
    .register(INoticeSource, { useExisting: GatewayConnection })
    .register(INoticeSource, { useExisting: Quotas })
    .register(StatusBar)
    .register(OmpChatProvider);
  const connection = container.resolve(GatewayConnection);
  const registry = container.resolve(ModelRegistry);
  const store = container.resolve(ReplyStore);
  const provider = container.resolve(OmpChatProvider);
  const quotas = container.resolve(Quotas);
  const statusBar = container.resolve(StatusBar);
  const utilityModels = container.resolve(UtilityModels);
  const never = {
    isCancellationRequested: false,
    onCancellationRequested: () => ({ dispose() {} }),
  };
  return {
    log: log,
    logs: logs,
    levels: levels,
    endpoint: endpoint,
    connection: connection,
    reconnect: () => connectionChanged.fire(),
    registry: registry,
    store: store,
    provider: provider,
    quotas: quotas,
    statusBar: statusBar,
    utilityModels: utilityModels,
    dispose: () => container.dispose(),
    rejected: rejected,
    models: async (): Promise<OmpModel[]> => provider.provideLanguageModelChatInformation({ silent: true }, never),
    async chat(
      model: OmpModel,
      messages: readonly Message[],
      options: object = {},
      token: object = never,
    ): Promise<Part[]> {
      const parts: Part[] = [];
      await provider.provideLanguageModelChatResponse(
        model,
        messages,
        { toolMode: 1, ...options } as ProvideLanguageModelChatResponseOptions,
        { report: (part) => void parts.push(part as Part) },
        token as never,
      );
      return parts;
    },
  };
}
