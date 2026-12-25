import type { ProvideLanguageModelChatResponseOptions } from "vscode";
import type { OmpModel } from "../../src/chat/models.ts";
import type { Message, Part } from "./harness.ts";
import { createContainer } from "@lppedd/di-wise-neo";
import { OmpChatProvider } from "../../src/chat/provider.ts";
import { ModelRegistry } from "../../src/chat/registry.ts";
import { ReplyStore } from "../../src/chat/replyStore.ts";
import { GatewaySetup } from "../../src/extension/gatewaySetup.ts";
import { UtilityModels } from "../../src/extension/utilityModels.ts";
import { Quotas } from "../../src/quota/quotas.ts";
import { QuotaList } from "../../src/quota/quotaList.ts";
import { QuotaStatusBar } from "../../src/quota/statusBar.ts";
import { IConnection, IExtensionContext, ILog } from "../../src/tokens.ts";

/**
 * Connects the extension's components to a gateway, without VS Code. Tests use it to list
 * models and to chat as VS Code would. It uses the same container as `activate`, but
 * replaces everything that would ask the user.
 */
export function createClient(url: string, token: string | undefined, storage = "/nonexistent") {
  const logs: string[] = [];
  const log = {
    info: (line: string) => logs.push(line),
    warn: (line: string) => logs.push(line),
    error: (line: string) => logs.push(line),
  } as never;
  const connection = { url: url, token: async () => token };
  const rejected = { count: 0 };
  const container = createContainer({ defaultScope: "Container" })
    .register(IExtensionContext, { useValue: { globalStorageUri: { fsPath: storage } } as never })
    .register(ILog, { useValue: log })
    .register(IConnection, { useValue: connection })
    .register(GatewaySetup, { useValue: { offerFix: async () => void rejected.count++ } as never })
    .register(ModelRegistry)
    .register(ReplyStore)
    .register(UtilityModels)
    .register(Quotas)
    .register(QuotaList)
    .register(QuotaStatusBar)
    .register(OmpChatProvider);
  const registry = container.resolve(ModelRegistry);
  const store = container.resolve(ReplyStore);
  const provider = container.resolve(OmpChatProvider);
  const quotas = container.resolve(Quotas);
  const quotaList = container.resolve(QuotaList);
  const statusBar = container.resolve(QuotaStatusBar);
  const never = {
    isCancellationRequested: false,
    onCancellationRequested: () => ({ dispose() {} }),
  };
  return {
    logs: logs,
    connection: connection,
    registry: registry,
    store: store,
    provider: provider,
    quotas: quotas,
    statusBar: statusBar,
    quotaList: quotaList,
    dispose: () => container.dispose(),
    rejected: rejected,
    models: async (): Promise<OmpModel[]> =>
      provider.provideLanguageModelChatInformation({ silent: true }, never as never),
    async chat(
      model: OmpModel,
      messages: readonly Message[],
      options: object = {},
      token: object = never,
    ): Promise<Part[]> {
      const parts: Part[] = [];
      await provider.provideLanguageModelChatResponse(
        model,
        messages as never,
        { toolMode: 1, ...options } as unknown as ProvideLanguageModelChatResponseOptions,
        { report: (part) => void parts.push(part as unknown as Part) },
        token as never,
      );
      return parts;
    },
  };
}
